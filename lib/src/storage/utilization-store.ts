// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * IndexedDB Cache for Batch Utilization Chunks
 *
 * Keeps a batch's bucket counters across reloads, in rows of 4096 bytes: 1024
 * uint32 counters each, whatever the batch's depth. The rows stay in this
 * browser; what another device resumes from is the published partition state.
 */

import type { StatePointer } from "../sync/partition-state"

// ============================================================================
// Types
// ============================================================================

/**
 * Cache entry for a single utilization chunk
 */
export interface ChunkCacheEntry {
  /** Batch ID (hex string) */
  batchId: string

  /** Chunk index within the depth-dependent layout */
  chunkIndex: number

  /** Serialized chunk data (4KB) */
  data: Uint8Array
}

/**
 * Metadata for a batch's utilization state
 */
export interface BatchMetadata {
  batchId: string
  /**
   * Per-partition "synced pointer": the published partition state (its
   * pointer entry number and reference) this device's local counter was last
   * in sync with. On a cold acquire, if nothing newer was published the
   * counter-chunk download is skipped and the local counter reused; either
   * way the pointer search starts from it. Keyed by partition index.
   */
  syncedPointers?: Record<number, StatePointer>
}

// ============================================================================
// IndexedDB Cache Manager
// ============================================================================

const DB_NAME = "swarm-utilization-store"
/**
 * Bumped when stored rows stop being readable by the current code: an upgrade
 * DROPS the stores rather than migrating them. This is a cache of utilisation
 * counters that re-derives itself on next use, and 0.x owes no migration (#661).
 */
const DB_VERSION = 5
const CHUNKS_STORE = "chunks"
const METADATA_STORE = "metadata"
/** Where the browser's contexts say that they saved a batch's counters */
const SAVED_CHANNEL = "swarm-utilization-saved"

/**
 * Manages IndexedDB cache for batch utilization chunks
 */
export class UtilizationStoreDB {
  private db: IDBDatabase | undefined
  private savedChannel: BroadcastChannel | undefined

  /**
   * Open the IndexedDB database
   */
  async open(): Promise<void> {
    if (this.db) return

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)

      request.onerror = () => {
        reject(new Error(`Failed to open IndexedDB: ${request.error}`))
      }

      // Fires when an upgrade is held up by another open connection (e.g.
      // a second tab on the trusted domain). The upgrade proceeds once that
      // connection closes — see the onversionchange handler below.
      request.onblocked = () => {
        console.warn(
          "[UtilizationStore] IndexedDB upgrade blocked by another open connection; waiting for it to close",
        )
      }

      request.onsuccess = () => {
        this.db = request.result
        // Release this connection if another tab needs to upgrade, so its
        // open() does not block indefinitely on us.
        this.db.onversionchange = () => {
          this.close()
        }
        resolve()
      }

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result

        // Any upgrade drops and recreates: rows from an older version are not
        // migrated, and utilization tracking re-initializes to defaults on next
        // use. See `DB_VERSION`.
        if (db.objectStoreNames.contains(CHUNKS_STORE)) {
          db.deleteObjectStore(CHUNKS_STORE)
        }
        if (db.objectStoreNames.contains(METADATA_STORE)) {
          db.deleteObjectStore(METADATA_STORE)
        }

        const chunksStore = db.createObjectStore(CHUNKS_STORE, {
          keyPath: ["batchId", "chunkIndex"],
        })

        // Index for querying by batchId
        chunksStore.createIndex("batchId", "batchId", { unique: false })

        // Metadata store
        db.createObjectStore(METADATA_STORE, { keyPath: "batchId" })
      }
    })
  }

  /**
   * Store a chunk in cache
   * @param entry - Cache entry to store
   */
  async putChunk(entry: ChunkCacheEntry): Promise<void> {
    await this.open()

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([CHUNKS_STORE], "readwrite")
      const store = transaction.objectStore(CHUNKS_STORE)

      const request = store.put(entry)

      request.onsuccess = () => resolve()
      request.onerror = () => {
        reject(new Error(`Failed to put chunk: ${request.error}`))
      }
    })
  }

  /**
   * Get all chunks for a batch
   * @param batchId - Batch ID (hex string)
   * @returns Array of cache entries (sorted by chunkIndex)
   */
  async getAllChunks(batchId: string): Promise<ChunkCacheEntry[]> {
    await this.open()

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([CHUNKS_STORE], "readonly")
      const store = transaction.objectStore(CHUNKS_STORE)
      const index = store.index("batchId")
      const request = index.getAll(batchId)

      request.onsuccess = () => {
        const entries = request.result as ChunkCacheEntry[]
        // Sort by chunkIndex for predictable order
        entries.sort((a, b) => a.chunkIndex - b.chunkIndex)
        resolve(entries)
      }

      request.onerror = () => {
        reject(new Error(`Failed to get all chunks: ${request.error}`))
      }
    })
  }

  /**
   * Get batch metadata
   * @param batchId - Batch ID (hex string)
   * @returns Metadata or undefined if not found
   */
  async getMetadata(batchId: string): Promise<BatchMetadata | undefined> {
    await this.open()

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([METADATA_STORE], "readonly")
      const store = transaction.objectStore(METADATA_STORE)
      const request = store.get(batchId)

      request.onsuccess = () =>
        resolve(request.result as BatchMetadata | undefined)
      request.onerror = () => {
        reject(new Error(`Failed to get metadata: ${request.error}`))
      }
    })
  }

  /**
   * Change a batch's metadata: `change` is given the stored record and
   * returns the one to store. Read and write are one transaction, so two
   * contexts of this browser changing the record at once each see the
   * other's change.
   */
  async updateMetadata(
    batchId: string,
    change: (existing: BatchMetadata | undefined) => BatchMetadata,
  ): Promise<void> {
    await this.open()

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([METADATA_STORE], "readwrite")
      const store = transaction.objectStore(METADATA_STORE)
      const read = store.get(batchId)
      read.onsuccess = () => {
        store.put(change(read.result as BatchMetadata | undefined))
      }

      transaction.oncomplete = () => resolve()
      transaction.onerror = () => {
        reject(new Error(`Failed to update metadata: ${transaction.error}`))
      }
      transaction.onabort = () => {
        reject(new Error(`Failed to update metadata: ${transaction.error}`))
      }
    })
  }

  /** Tell every context that shares this storage that a batch's rows changed. */
  announceSaved(batchId: string): void {
    if (typeof BroadcastChannel === "undefined") return
    this.savedChannel ??= new BroadcastChannel(SAVED_CHANNEL)
    this.savedChannel.postMessage(batchId)
  }

  /**
   * Hear of every batch whose rows were saved, by this context as well.
   * Returns the way to stop.
   */
  onSaved(handler: (batchId: string) => void): () => void {
    if (typeof BroadcastChannel === "undefined") return () => {}
    // A channel does not deliver to itself, so not the one announced on.
    const channel = new BroadcastChannel(SAVED_CHANNEL)
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data === "string") handler(data)
    }
    return () => channel.close()
  }

  /**
   * Close the database connection
   */
  close(): void {
    this.savedChannel?.close()
    this.savedChannel = undefined
    if (this.db) {
      this.db.close()
      this.db = undefined
    }
  }
}
