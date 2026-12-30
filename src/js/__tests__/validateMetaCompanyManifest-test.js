/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

import {jest} from '@jest/globals';
import {validateMetaCompanyManifest} from '../background/validateMetaCompanyManifest';

const validate = (status, body) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  window.fetch = async () => ({
    ok: status === 200,
    status,
    json: async () => JSON.parse(body),
  });
  return validateMetaCompanyManifest('root', {}, [], 'whatsapp.com', '1');
};

it.each([
  [403, '{"err":"Forbidden"}'],
  [429, '{"err":"Too many requests"}'],
  [503, 'Service unavailable'],
  [200, '<html>Sign in to this network</html>'],
])('cannot tell when the lookup answers %i %s', async (status, body) => {
  expect(await validate(status, body)).toEqual({
    valid: false,
    reason: 'UNKNOWN_ENDPOINT_ISSUE',
  });
});

it.each([
  [404, '{"err":"No hash for this version"}'],
  [200, '{"root_hash":"other"}'],
])(
  'rejects the manifest when the lookup answers %i %s',
  async (status, body) => {
    expect(await validate(status, body)).toEqual({
      valid: false,
      reason: 'ROOT_HASH_VERFIY_FAIL_3RD_PARTY',
    });
  },
);
