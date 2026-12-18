/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

import {isLocalDocument} from '../content/iFrameUtils';

describe('isLocalDocument', () => {
  it('matches the documents a page creates rather than loads', () => {
    expect(
      ['about:', 'blob:', 'data:', 'https:'].map(protocol =>
        isLocalDocument({protocol}),
      ),
    ).toEqual([true, true, true, false]);
  });
});
