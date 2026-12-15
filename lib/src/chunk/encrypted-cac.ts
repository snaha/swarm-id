// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Bytes, Reference, Span } from "@ethersphere/bee-js"
import { calculateChunkAddress, keccak256 } from "@ethersphere/core-sdk"
import { MAX_PAYLOAD_SIZE, MIN_PAYLOAD_SIZE } from "./constants"
import { newChunkEncrypter, decryptChunkData, type Key } from "./encryption"

const ENCODER = new TextEncoder()

const SOC_CHUNK_KEY_DOMAIN = ENCODER.encode("swarm-id/soc-chunk-key/v1")

/**
 * The key an encrypted SOC's chunk is encrypted with: the caller's key bound to
 * the SOC's address. Swarm's chunk encryption XORs with a keystream fixed by
 * the key, so one key used as-is over many SOCs would let a payload known in
 * one decrypt the same bytes of every other (GHSA-6fh9-7572-rmf9).
 *
 * Ceiling: a SOC rewritten at the same address reuses its keystream.
 */
export function socChunkKey(key: Uint8Array, socAddress: Uint8Array): Key {
  const input = new Uint8Array(
    SOC_CHUNK_KEY_DOMAIN.length + key.length + socAddress.length,
  )
  input.set(SOC_CHUNK_KEY_DOMAIN, 0)
  input.set(key, SOC_CHUNK_KEY_DOMAIN.length)
  input.set(socAddress, SOC_CHUNK_KEY_DOMAIN.length + key.length)
  return keccak256(input)
}

/**
 * Encrypted chunk interface
 *
 * The reference includes both the chunk address and the encryption key (64 bytes total)
 */
export interface EncryptedChunk {
  readonly data: Uint8Array // encrypted span + encrypted data
  readonly encryptionKey: Key // 32 bytes
  readonly span: Span // original (unencrypted) span
  readonly payload: Bytes // encrypted payload
  readonly address: Reference // BMT hash of encrypted data
  readonly reference: Reference // 64 bytes: address (32) + encryption key (32)
}

/**
 * Creates an encrypted content addressed chunk
 *
 * Process:
 * 1. Create chunk with span + payload
 * 2. Encrypt the chunk data
 * 3. Calculate BMT hash on encrypted data
 * 4. Return reference = address + encryption key (64 bytes)
 *
 * @param payloadBytes the data to be stored in the chunk
 * @param encryptionKey optional encryption key (if not provided, a random key will be generated)
 */
export function makeEncryptedContentAddressedChunk(
  payloadBytes: Uint8Array | string,
  encryptionKey?: Key,
): EncryptedChunk {
  if (!(payloadBytes instanceof Uint8Array)) {
    payloadBytes = ENCODER.encode(payloadBytes)
  }

  if (
    payloadBytes.length < MIN_PAYLOAD_SIZE ||
    payloadBytes.length > MAX_PAYLOAD_SIZE
  ) {
    throw new RangeError(
      `payload size ${payloadBytes.length} exceeds limits [${MIN_PAYLOAD_SIZE}, ${MAX_PAYLOAD_SIZE}]`,
    )
  }

  // Create the original chunk data (span + payload)
  const span = Span.fromBigInt(BigInt(payloadBytes.length))
  const chunkData = Bytes.concat(span.toUint8Array(), payloadBytes)

  // Encrypt the chunk
  const encrypter = newChunkEncrypter()
  const { key, encryptedSpan, encryptedData } = encrypter.encryptChunk(
    chunkData,
    encryptionKey,
  )

  // Concatenate encrypted span and data
  const encryptedChunkData = Bytes.concat(encryptedSpan, encryptedData)

  // Calculate BMT address on encrypted data
  const address = calculateChunkAddress(encryptedChunkData)

  // Create 64-byte reference: address (32 bytes) + encryption key (32 bytes)
  const reference = new Reference(Bytes.concat(address.toUint8Array(), key))

  return {
    data: encryptedChunkData,
    encryptionKey: key,
    span,
    payload: new Bytes(encryptedChunkData.slice(Span.LENGTH)),
    address,
    reference,
  }
}

/**
 * Decrypts an encrypted chunk given the encryption key
 *
 * @param encryptedChunkData The encrypted chunk data (span + payload)
 * @param encryptionKey The 32-byte encryption key
 */
export function decryptEncryptedChunk(
  encryptedChunkData: Uint8Array,
  encryptionKey: Key,
): Uint8Array {
  return decryptChunkData(encryptionKey, encryptedChunkData)
}

/**
 * Extracts encryption key from a 64-byte encrypted reference
 *
 * @param reference 64-byte reference (address + key)
 */
export function extractEncryptionKey(reference: Reference): Key {
  const refBytes = reference.toUint8Array()
  if (refBytes.length !== 64) {
    throw new Error(
      `Invalid encrypted reference length: ${refBytes.length}, expected 64`,
    )
  }

  return refBytes.slice(32, 64)
}

/**
 * Extracts the chunk address from a 64-byte encrypted reference
 *
 * @param reference 64-byte reference (address + key)
 */
export function extractChunkAddress(reference: Reference): Reference {
  const refBytes = reference.toUint8Array()
  if (refBytes.length !== 64) {
    throw new Error(
      `Invalid encrypted reference length: ${refBytes.length}, expected 64`,
    )
  }

  return new Reference(refBytes.slice(0, 32))
}
