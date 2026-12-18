/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

import {jest} from '@jest/globals';
import {MANIFEST_TIMEOUT} from '../config';
import {
  recordValidatedManifest,
  addManifestWaiter,
} from '../background/manifestWaiters';

describe('addManifestWaiter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  // Each test uses its own version: validated manifests stay validated.
  const wait = (version, otherType) => {
    const waiter = {
      origin: 'FACEBOOK',
      version,
      otherType,
      respond: jest.fn(),
      onTimeout: jest.fn(),
    };
    addManifestWaiter(waiter);
    return waiter;
  };
  const validate = (version, otherType) =>
    recordValidatedManifest({origin: 'FACEBOOK', version, otherType});

  it('answers once the manifest is validated', () => {
    const waiter = wait('1', 'main');

    validate('1', 'main');
    jest.advanceTimersByTime(MANIFEST_TIMEOUT);

    expect(waiter.respond.mock.calls).toEqual([[true]]);
    expect(waiter.onTimeout).not.toHaveBeenCalled();
  });

  it('answers right away for a manifest validated earlier', () => {
    validate('2', 'main');

    const waiter = wait('2', 'main');

    expect(waiter.respond.mock.calls).toEqual([[true]]);
  });

  it('gives up if only another type of the manifest is validated in time', () => {
    const waiter = wait('3', 'main');

    validate('3', 'longtail');
    jest.advanceTimersByTime(MANIFEST_TIMEOUT);

    expect(waiter.respond.mock.calls).toEqual([[false]]);
    expect(waiter.onTimeout).toHaveBeenCalled();
  });
});
