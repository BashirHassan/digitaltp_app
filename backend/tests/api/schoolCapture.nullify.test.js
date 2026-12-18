/**
 * Nullify an approved supervisor capture (Head of TP / super admin).
 *
 * The database is mocked: a fake transaction connection answers each SQL statement by
 * its shape, so these tests pin down what the handler decides - which request it
 * voids, whether it puts the school's data back, and what it records - not MySQL.
 */

jest.mock('../../src/db/database', () => ({
  query: jest.fn(),
  queryOne: jest.fn(),
  transaction: jest.fn(),
}));

const { queryOne, transaction } = require('../../src/db/database');
const controller = require('../../src/controllers/schoolCaptureController');

const ASSIGNMENT = { id: 7, institution_id: 3, session_id: 9, supervisor_id: 21, master_school_id: 500, status: 'active' };

const APPROVED_LOCATION = {
  id: 88,
  institution_school_id: 61,
  master_school_id: 500,
  proposed_latitude: '10.5000000',
  proposed_longitude: '11.5000000',
  previous_latitude: '10.2000000',
  previous_longitude: '11.2000000',
  risk_level: 'medium',
};

const APPROVED_PRINCIPAL = {
  id: 91,
  institution_school_id: 61,
  master_school_id: 500,
  proposed_principal_name: 'MRS A BELLO',
  proposed_principal_phone: '08031234567',
  previous_principal_name: 'MR OLD',
  previous_principal_phone: '08000000000',
};

/** Fake connection. `world` says what the database holds for this scenario. */
function fakeConnection(world) {
  const log = [];
  const conn = {
    log,
    execute: jest.fn(async (sql, params) => {
      log.push({ sql, params });
      if (/FROM school_location_update_requests\s+WHERE master_school_id = \? AND session_id/.test(sql)) {
        return [world.location ? [world.location] : []];
      }
      if (/FROM school_principal_update_requests\s+WHERE master_school_id/.test(sql)) {
        return [world.principal ? [world.principal] : []];
      }
      if (/^\s*UPDATE school_(location|principal)_update_requests/.test(sql)) return [{ affectedRows: 1 }];
      if (/ST_Latitude\(location\)/.test(sql)) return [[world.masterPoint || {}]];
      if (/SELECT principal_name, principal_phone FROM master_schools/.test(sql)) return [[world.masterPrincipal || {}]];
      if (/SELECT reviewed_at, institution_id FROM school_location_update_requests/.test(sql)) {
        return [world.earlierApproved ? [world.earlierApproved] : []];
      }
      return [{ affectedRows: 1 }];
    }),
    query: jest.fn(async (sql, rows) => {
      log.push({ sql, rows });
      return [{ affectedRows: 1 }];
    }),
  };
  return conn;
}

async function run(world, body, { assignment = ASSIGNMENT } = {}) {
  queryOne.mockResolvedValue(assignment);
  const conn = fakeConnection(world);
  transaction.mockImplementation(async (fn) => fn(conn));
  const req = {
    params: { institutionId: '3', id: '7' },
    body,
    user: { id: 2 },
    ip: '10.0.0.1',
    get: () => 'jest',
  };
  const res = { json: jest.fn() };
  const next = jest.fn();
  await controller.nullifyCapture(req, res, next);
  return { conn, res, next };
}

const sqlOf = (conn, pattern) => conn.log.filter((entry) => pattern.test(entry.sql));

beforeEach(() => jest.clearAllMocks());

describe('nullifyCapture', () => {
  it('voids the approved location and puts the previous point back', async () => {
    const { conn, res, next } = await run(
      {
        location: APPROVED_LOCATION,
        masterPoint: { latitude: 10.5, longitude: 11.5 },
        earlierApproved: { reviewed_at: '2026-10-01 10:00:00', institution_id: 4 },
      },
      { parts: ['location'], reason: 'Recorded at home' }
    );

    expect(next).not.toHaveBeenCalled();

    const [mark] = sqlOf(conn, /^\s*UPDATE school_location_update_requests/);
    expect(mark.sql).toMatch(/status = 'rejected'/);
    expect(mark.sql).toMatch(/status = 'approved'/); // guarded: only an approved row can be voided
    expect(mark.params).toEqual(['Nullified for recapture: Recorded at home', 2, 88, 3]);

    const [restore] = sqlOf(conn, /^\s*UPDATE master_schools/);
    expect(restore.params).toEqual(['POINT(10.2 11.2)', '2026-10-01 10:00:00', 4, 500]);

    const [events] = conn.query.mock.calls[0][1]; // INSERT ... VALUES ? takes [rows]
    expect(events).toHaveLength(1);
    const [event] = events;
    // columns: institution, session, assignment, school, supervisor(4), actor(5), actor_type(6), event_type(7), request_type(8), request_id(9), summary(10), metadata(11)
    expect(event.slice(4, 11)).toEqual([21, 2, 'admin', 'request_nullified', 'location', 88, 'Location nullified for recapture']);
    expect(JSON.parse(event[11])).toMatchObject({ reason: 'Recorded at home', record_restored: true, nullified_latitude: 10.5 });

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: { nullified: [{ part: 'location', request_id: 88, reverted: true }], skipped: [] },
      })
    );
  });

  it('clears the point and verification when nothing was on file before', async () => {
    const { conn } = await run(
      {
        location: { ...APPROVED_LOCATION, previous_latitude: null, previous_longitude: null },
        masterPoint: { latitude: 10.5, longitude: 11.5 },
        earlierApproved: { reviewed_at: '2026-10-01 10:00:00', institution_id: 4 },
      },
      { parts: ['location'], reason: 'Recorded at home' }
    );

    const [restore] = sqlOf(conn, /^\s*UPDATE master_schools/);
    expect(restore.sql).toMatch(/location = NULL/);
    expect(restore.params).toEqual([null, null, 500]);
  });

  it('leaves the school alone when a later approval already moved its point', async () => {
    const { conn, res } = await run(
      { location: APPROVED_LOCATION, masterPoint: { latitude: 10.9, longitude: 11.9 } },
      { parts: ['location'], reason: 'Recorded at home' }
    );

    expect(sqlOf(conn, /^\s*UPDATE master_schools/)).toHaveLength(0);
    // ...but the submission is still voided so the supervisor can recapture
    expect(sqlOf(conn, /^\s*UPDATE school_location_update_requests/)).toHaveLength(1);
    expect(res.json.mock.calls[0][0].data.nullified).toEqual([{ part: 'location', request_id: 88, reverted: false }]);
  });

  it('restores the principal on file before, when the school still holds this one', async () => {
    const { conn } = await run(
      {
        principal: APPROVED_PRINCIPAL,
        masterPrincipal: { principal_name: 'Mrs A Bello', principal_phone: '08031234567' }, // case-insensitive match
      },
      { parts: ['principal'], reason: 'Wrong person' }
    );

    const [restore] = sqlOf(conn, /^\s*UPDATE master_schools/);
    expect(restore.params).toEqual(['MR OLD', '08000000000', 500]);
    expect(sqlOf(conn, /^\s*UPDATE school_principal_update_requests/)).toHaveLength(1);
  });

  it('only looks at the assigned supervisor\'s own submissions', async () => {
    const { conn } = await run({ location: APPROVED_LOCATION, masterPoint: { latitude: 10.5, longitude: 11.5 } }, {
      parts: ['location'],
      reason: 'Recorded at home',
    });
    const [select] = sqlOf(conn, /FROM school_location_update_requests\s+WHERE master_school_id = \? AND session_id/);
    expect(select.sql).toMatch(/submitted_by_user_id = \?/);
    expect(select.sql).toMatch(/institution_id = \?/);
    expect(select.params).toEqual([500, 9, 3, 21]);
  });

  it('refuses when the supervisor has nothing approved to nullify', async () => {
    const { res, next } = await run({}, { parts: ['location', 'principal'], reason: 'Recorded at home' });
    expect(res.json).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toMatchObject({ message: expect.stringMatching(/no approved submission/i) });
  });

  it('reports a part with nothing approved as skipped while nullifying the other', async () => {
    const { res } = await run(
      { location: APPROVED_LOCATION, masterPoint: { latitude: 10.5, longitude: 11.5 } },
      { parts: ['location', 'principal'], reason: 'Recorded at home' }
    );
    const { data } = res.json.mock.calls[0][0];
    expect(data.nullified.map((n) => n.part)).toEqual(['location']);
    expect(data.skipped).toEqual(['principal']);
  });

  it('refuses a cancelled assignment', async () => {
    const { next } = await run({ location: APPROVED_LOCATION }, { parts: ['location'], reason: 'Recorded at home' }, {
      assignment: { ...ASSIGNMENT, status: 'cancelled' },
    });
    expect(next.mock.calls[0][0]).toMatchObject({ message: expect.stringMatching(/only active/i) });
    expect(transaction).not.toHaveBeenCalled();
  });
});
