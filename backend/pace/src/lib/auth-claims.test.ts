// Committed unit tests (#100). Runner is node:test, built into Node 20 —
// no test-runner dependency, matching the precedent set by the Python
// tests in backend/architect ("no pytest dependency — see #100").
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  getClaims,
  getUserId,
  getGroups,
  hasGroup,
  isReviewer,
  isPaceAdmin,
  REVIEWER_GROUP,
  PACE_ADMIN_GROUP,
} from './auth-claims.js';

test('getClaims reads HTTP API v2 jwt.claims', () => {
  const event = {
    requestContext: { authorizer: { jwt: { claims: { sub: 'user-v2' } } } },
  };
  assert.deepEqual(getClaims(event), { sub: 'user-v2' });
  assert.equal(getUserId(event), 'user-v2');
});

test('getClaims reads REST authorizer claims', () => {
  const event = {
    requestContext: { authorizer: { claims: { sub: 'user-rest' } } },
  };
  assert.deepEqual(getClaims(event), { sub: 'user-rest' });
  assert.equal(getUserId(event), 'user-rest');
});

test('jwt.claims wins when both shapes are present', () => {
  const event = {
    requestContext: {
      authorizer: {
        claims: { sub: 'user-rest' },
        jwt: { claims: { sub: 'user-v2' } },
      },
    },
  };
  assert.equal(getUserId(event), 'user-v2');
});

test('absent authorizer yields empty claims and undefined user', () => {
  assert.deepEqual(getClaims({}), {});
  assert.equal(getUserId({}), undefined);
  assert.deepEqual(getClaims({ requestContext: {} }), {});
  assert.equal(getUserId({ requestContext: { authorizer: {} } }), undefined);
});

test('non-string sub is rejected rather than coerced', () => {
  // A numeric or object sub must not be returned as a user id — callers
  // treat a truthy return as an authenticated principal.
  assert.equal(
    getUserId({ requestContext: { authorizer: { claims: { sub: 12345 } } } }),
    undefined,
  );
  assert.equal(
    getUserId({ requestContext: { authorizer: { claims: { sub: null } } } }),
    undefined,
  );
  assert.equal(
    getUserId({ requestContext: { authorizer: { claims: {} } } }),
    undefined,
  );
});

// --- getGroups / isReviewer (task 11, Req 10.1/10.3) -----------------------
// The reviewer/approver group gate reads `cognito:groups` from the VERIFIED
// authorizer claims. Cognito serializes that claim two ways depending on the
// authorizer path; getGroups must tolerate both and reject anything else.

test('getGroups parses the JSON array form (HTTP API v2)', () => {
  const event = {
    requestContext: {
      authorizer: {
        jwt: { claims: { 'cognito:groups': ['forge-pace-reviewer', 'forge-pace-admin'] } },
      },
    },
  };
  assert.deepEqual(getGroups(event), ['forge-pace-reviewer', 'forge-pace-admin']);
});

test('getGroups parses the bracketed space-separated string form', () => {
  const event = {
    requestContext: {
      authorizer: {
        claims: { 'cognito:groups': '[forge-pace-reviewer forge-pace-admin]' },
      },
    },
  };
  assert.deepEqual(getGroups(event), ['forge-pace-reviewer', 'forge-pace-admin']);
});

test('getGroups parses a comma-separated string form', () => {
  const event = {
    requestContext: {
      authorizer: { claims: { 'cognito:groups': 'forge-pace-reviewer,forge-internal' } },
    },
  };
  assert.deepEqual(getGroups(event), ['forge-pace-reviewer', 'forge-internal']);
});

test('getGroups returns [] when the claim is absent or the wrong type', () => {
  assert.deepEqual(getGroups({}), []);
  assert.deepEqual(
    getGroups({ requestContext: { authorizer: { claims: {} } } }),
    [],
  );
  assert.deepEqual(
    getGroups({ requestContext: { authorizer: { claims: { 'cognito:groups': 123 } } } }),
    [],
  );
  // A single empty-string claim yields no groups.
  assert.deepEqual(
    getGroups({ requestContext: { authorizer: { claims: { 'cognito:groups': '' } } } }),
    [],
  );
  // Non-string array members are dropped, not coerced.
  assert.deepEqual(
    getGroups({
      requestContext: { authorizer: { claims: { 'cognito:groups': ['forge-pace-reviewer', 5, null] } } },
    }),
    ['forge-pace-reviewer'],
  );
});

test('hasGroup is a membership test over the verified claims', () => {
  const event = {
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['forge-pace-admin'] } } },
    },
  };
  assert.equal(hasGroup(event, 'forge-pace-admin'), true);
  assert.equal(hasGroup(event, REVIEWER_GROUP), false);
});

test('isReviewer is true only for a member of the reviewer group', () => {
  const reviewer = {
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': [REVIEWER_GROUP] } } },
    },
  };
  // A PACE runner (admin only) is NOT a reviewer — that is the SoD boundary.
  const runnerOnly = {
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['forge-pace-admin'] } } },
    },
  };
  assert.equal(isReviewer(reviewer), true);
  assert.equal(isReviewer(runnerOnly), false);
  assert.equal(isReviewer({}), false);
  // Bracketed-string form also grants the role.
  assert.equal(
    isReviewer({
      requestContext: {
        authorizer: { claims: { 'cognito:groups': `[forge-internal ${REVIEWER_GROUP}]` } },
      },
    }),
    true,
  );
});


test('isPaceAdmin does not grant runner powers to a reviewer-only user', () => {
  const admin = {
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': [PACE_ADMIN_GROUP] } } },
    },
  };
  const reviewer = {
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': [REVIEWER_GROUP] } } },
    },
  };
  assert.equal(isPaceAdmin(admin), true);
  assert.equal(isPaceAdmin(reviewer), false);
  assert.equal(isPaceAdmin({}), false);
});
