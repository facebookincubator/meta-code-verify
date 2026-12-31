/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Returns the hash that is listed for the version, undefined if there is none,
 * or null if the lookup failed.
 */
export async function getCFRootHash(
  host: string,
  version: string,
): Promise<string | undefined | null> {
  try {
    const response = await fetch(
      'https://api.privacy-auditability.cloudflare.com/v1/hash/' +
        `${encodeURIComponent(host)}/${encodeURIComponent(version)}`,
      {method: 'GET'},
    );
    // Only a 404 says that the version isn't listed. Other errors say nothing
    // about it.
    if (response.ok || response.status === 404) {
      const {root_hash: rootHash} = await response.json();
      return rootHash;
    }
    console.error('error fetching hash from CF', response.status);
  } catch (error) {
    console.error('error fetching hash from CF', error);
  }
  return null;
}
