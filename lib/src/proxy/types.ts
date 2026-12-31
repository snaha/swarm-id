// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Upload progress information
 */
export interface UploadProgress {
  total: number // Total chunks to upload
  processed: number // Chunks uploaded so far
}
