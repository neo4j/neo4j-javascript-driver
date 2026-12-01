/**
 * Copyright (c) "Neo4j"
 * Neo4j Sweden AB [https://neo4j.com]
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import Integer, { int, isInt } from '../integer.ts'
import { BoltProvider } from '../internal/bolt-provider.ts'
import { EncryptedValue } from './encrypted-value.ts'
import { EncapsulatedKeyManager } from './encapsulated-key-manager.ts'
import CryptoProvider from './node/crypto.ts'
import { isDate, isDateTime, isDuration, isLocalDateTime, isLocalTime, isTime } from '../temporal-types.ts'
import type { Duration, Date, Time, LocalDateTime, LocalTime, DateTime } from '../temporal-types.ts'
import { isVector } from '../vector.ts'
import { isPoint } from '../spatial-types.ts'
import { isUUID } from '../uuid.ts'
import type UUID from '../uuid.ts'
import { EncryptionProfile } from './encryption-profile.ts'
import { newError } from '../error.ts'
import { EncapsulatedKeyRecord } from './encapsulated-key.ts'
import { stringify } from '../json.ts'
import { ProtocolVersion } from '../protocol-version.ts'
import UnsupportedType from '../unsupported-type.ts'

const supportedAADTypes: string[] = ['BOOLEAN', 'DATE', 'INTEGER', 'LOCAL TIME', 'POINT', 'STRING', 'ZONED TIME', 'UUID', 'BYTES']

/**
 * Provides Neo4j Property Encryption functions.
 *
 * @since 6.3.0
 * @experimental Part of the Client-Side Encrytion preview feature
 */
export default class EncryptionService {
  private readonly _boltProvider: BoltProvider
  private readonly _profiles: Map<string, { profile: EncryptionProfile, keyManager: EncapsulatedKeyManager }>
  private readonly _cryptoProvider: CryptoProvider
  /**
   * @private
   */
  constructor (boltProvider: BoltProvider, profiles: EncryptionProfile[]) {
    this._boltProvider = boltProvider
    this._profiles = new Map<string, { profile: EncryptionProfile, keyManager: EncapsulatedKeyManager }>()
    profiles.forEach((profile) => {
      if (this._profiles.has(profile.name)) {
        throw newError(`Multiple profiles with name ${profile.name} configured, each profile must have a unique name.`)
      }
      this._profiles.set(profile.name, { profile, keyManager: new EncapsulatedKeyManager(profile, profile.encapsulationService) })
    })
    this._cryptoProvider = new CryptoProvider()
  }

  /**
   * Encrypts data with AES-GCM 256 into a byte array ready to be saved an a property in a Neo4j database.
   * The byte array includes metadata required to allow another Neo4j Driver configured with the same {@link EncapsulatedKeyRecordRepository} to decrypt the data.
   *
   * @param {Object} encryptRequest - The value to encrypt and associated metadata for the encryption
   * @param {any} encryptRequest.value - The value to encrypt, must be a value able to be saved as a Neo4j Property.
   * @param {string | Object | undefined} encryptRequest.keyOptions - Used to determine the key to be used, a plain string is assumed to be the id, if omitted the encryption profile's default key reference will be used
   * @param {string} encryptRequest.encryptionProfile - Name of the {@link EncryptionProfile} to use, must be provided unless the driver is configured with only 1 profile.
   * @param {any | undefined} encryptRequest.aad - Additional Authenticated Data for the encryption.
   *
   * @returns {Promise<Int8Array>} A Int8Array that can be stored as a ByteArray in a Neo4j database.
   */
  async encrypt (encryptRequest: { value: any, keyOptions: string | { alias?: string, id?: string }, encryptionProfile?: string, aad?: any }): Promise<Int8Array> {
    const profile = this._getProfile(encryptRequest.encryptionProfile)
    const { typeName, typeProtocolMajor, typeProtocolMinor } = this._identifyType(encryptRequest.value)
    const encodedValue = this._boltProvider.encodeValue(encryptRequest.value)
    let encodedAAD
    let aadType
    if (encryptRequest.aad !== undefined) {
      aadType = this._identifyType(encryptRequest.aad)
      if (!supportedAADTypes.includes(aadType.typeName)) {
        throw newError(`Unsupported AAD property type ${aadType.typeName}, supported values are ${supportedAADTypes.toString()}`)
      }
      encodedAAD = this._boltProvider.encodeValue(encryptRequest.aad)
    }
    const key = await this._getKeyRecord(profile.profile, encryptRequest.keyOptions)
    try {
      const decapsulatedKey = await this._decapsulateKey(profile.profile, key)
      const { cyphertext, iv } = await this._cryptoProvider.encrypt(decapsulatedKey, encodedValue, encodedAAD)
      const metadata = {
        key_id: key.id(),
        iv: new Int8Array(iv.buffer),
        aad: encodedAAD !== undefined ? new Int8Array(encodedAAD) : undefined,
        aad_encoding_scheme_major: aadType?.typeProtocolMajor,
        aad_encoding_scheme_minor: aadType?.typeProtocolMinor
      }
      return this._boltProvider.encodeObject(new EncryptedValue(new Int8Array(cyphertext), profile.profile.name, profile.profile.type, profile.profile.version, typeName, typeProtocolMajor, typeProtocolMinor, metadata))
    } catch (e) {
      throw newError('Property encryption failed due to internal error - Please ensure your inputs are valid.', '50N42', e as Error)
    }
  }

  /**
   * Decrypts data encrypted with this or another Neo4j Driver's {@link EncryptionService#encrypt} function.
   *
   * @param {Object} decryptRequest - Object containing encrypted ciphertext and required metadata.
   * @param {Int8Array} decryptRequest.ciphertext - The encrypted ciphertext
   * @param {any | undefined} decryptRequest.aad - The Additional Authenticated Data to verify when decrypting
   * @param {boolean | undefined} decryptRequest.usePersistedAad - Wether to use the persisted aad data stored with the ciphertext, mutually exclusive with decryptRequest.aad
   *
   * @returns {Promise<T | UnsupportedType>} The decrypted property or an {@link UnsupportedType} if decoding the decrypted bytes failed.
   */
  async decrypt<T>(decryptRequest: { ciphertext: Int8Array, usePersistedAad?: boolean, aad?: any }): Promise<T | UnsupportedType> {
    let encodedAAD
    const struct = this._boltProvider.decodeObject(decryptRequest.ciphertext)
    if (struct.typeProtocolMajor.notEquals(int(1)) || struct.typeProtocolMinor.greaterThan(int(0))) {
      return new UnsupportedType('Undecryptable Value', struct.typeProtocolMajor.toNumber(), struct.typeProtocolMinor.toNumber(), 'Encrypted value was encoded with a newer driver, you must update your driver version to decode it.')
    }
    if (struct.profileType === 'ENVELOPE' && struct.profileVersion.equals(int(1))) {
      if (decryptRequest.usePersistedAad === true) {
        encodedAAD = struct.metadata.aad !== undefined ? struct.metadata.aad.buffer : undefined
      } else if (decryptRequest.aad !== undefined) {
        const aadType = this._identifyType(decryptRequest.aad)
        // The below if statement functions until there are multiple major version encoding schemes.
        if (
          struct.metadata.aad_encoding_scheme_major == null || struct.metadata.aad_encoding_scheme_minor == null ||
          aadType.typeProtocolMajor.equals(struct.metadata.aad_encoding_scheme_major) || aadType.typeProtocolMinor.equals(struct.metadata.aad_encoding_scheme_minor)
        ) {
          encodedAAD = this._boltProvider.encodeAAD(decryptRequest.aad, new ProtocolVersion(aadType.typeProtocolMajor.toNumber(), aadType.typeProtocolMinor.toNumber()))
        } else {
          throw newError('AAD used to encrypt was encoded with a different encoding scheme than this driver supports')
        }
      }
      const profile = this._getProfile(struct.profileName)
      try {
        const key = await this._getKeyRecord(profile.profile, struct.metadata.key_id)
        const decapsulatedKey = await this._decapsulateKey(profile.profile, key)
        const decodedValue = this._boltProvider.decodeValue(await this._cryptoProvider.decrypt(decapsulatedKey, struct.metadata.iv, struct.cipherOutput.buffer as ArrayBuffer, encodedAAD), new ProtocolVersion(struct.typeProtocolMajor.toNumber(), struct.typeProtocolMinor.toNumber()))
        const type = this._identifyType(decodedValue)
        if (type.typeProtocolMajor.equals(struct.typeProtocolMajor) && type.typeProtocolMinor.equals(struct.typeProtocolMinor)) {
          return decodedValue
        } else {
          return new UnsupportedType(`Encrypted<${type.typeName}>`, struct.typeProtocolMajor.toNumber(), struct.typeProtocolMinor.toNumber(), 'Encrypted value was encoded with a driver too old for this driver to read it.')
        }
      } catch (e) {
        throw newError('Property decryption failed due to internal error - Please ensure you are using the same key and AAD as were used for encryption.', '50N42', e as Error)
      }
    } else {
      throw newError(`Unsupported encryption profile version ${struct.profileVersion.toString()} of profile type ${struct.profileType}.`)
    }
  }

  /**
   * Returns the key manager for the specified profile
   *
   * @param {string | undefined} profileName name of the profile to get the key manager of, can be omitted if driver is configured with only one encryption profile
   * @returns {EncapsulatedKeyManager} The key manager of the specified profile.
   */
  keyManager (profileName?: string): EncapsulatedKeyManager {
    const profile = this._getProfile(profileName)
    return profile.keyManager
  }

  // This function will need to be dynamic based on which version of the encoding is being used, currently only 1.0 (based on bolt 6.1) exists.
  private _identifyType (value: any): { typeName: string, typeProtocolMajor: Integer, typeProtocolMinor: Integer, verification: (_: any) => boolean } {
    if (value === null) {
      const verification: (_: any) => boolean = (_: any) => { throw newError('Encrypted arrays cannot contain null values') }
      return { typeName: 'NULL', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (typeof value === 'string') {
      const verification: (value: any) => value is string = (value: any) => typeof value === 'string'
      return { typeName: 'STRING', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (typeof value === 'boolean') {
      const verification: (value: any) => value is boolean = (value: any) => typeof value === 'boolean'
      return { typeName: 'BOOLEAN', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (typeof value === 'number') {
      const verification: (value: any) => value is number = (value: any) => typeof value === 'number'
      return { typeName: 'FLOAT', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (typeof value === 'bigint') {
      const verification: (value: any) => value is BigInt = (value: any) => typeof value === 'bigint'
      return { typeName: 'INTEGER', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isInt(value)) {
      const verification: (value: any) => value is Integer = (value: any) => isInt(value)
      return { typeName: 'INTEGER', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isDate(value)) {
      const verification: (value: any) => value is Date = (value: any) => isDate(value)
      return { typeName: 'DATE', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isDuration(value)) {
      const verification: (value: any) => value is Duration = (value: any) => isDuration(value)
      return { typeName: 'DURATION', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isVector(value)) {
      const verification: (_: any) => boolean = (_: any) => { throw newError('Encrypted arrays cannot contain vector values') }
      return { typeName: 'VECTOR', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (value instanceof Int8Array) {
      const verification: (value: any) => value is Int8Array = (value: any) => value instanceof Int8Array
      return { typeName: 'BYTES', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isLocalDateTime(value)) {
      const verification: (value: any) => value is LocalDateTime = (value: any) => isLocalDateTime(value)
      return { typeName: 'LOCAL DATETIME', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isLocalTime(value)) {
      const verification: (value: any) => value is LocalTime = (value: any) => isLocalTime(value)
      return { typeName: 'LOCAL TIME', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isDateTime(value)) {
      const verification: (value: any) => value is DateTime = (value: any) => isDateTime(value)
      return { typeName: 'ZONED DATETIME', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isTime(value)) {
      const verification: (value: any) => value is Time = (value: any) => isTime(value)
      return { typeName: 'ZONED TIME', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isPoint(value)) {
      const verification: (point: any) => boolean = (point: any) => {
        if (isPoint(point)) {
          if ((point.srid instanceof BigInt ? Integer.fromString(point.srid.toString()) : int(point.srid))
            .notEquals(
              value.srid instanceof BigInt ? Integer.fromString(value.srid.toString()) : int(value.srid)
            )) {
            throw newError('Encrypted arrays of Points must only contain Points with identical srids')
          }
          if ((point.z == null && value.z != null) || (point.z != null && value.z == null)) {
            throw newError('Encrypted arrays of Points must only contain Points of the same dimensionality.')
          }
          return true
        }
        return false
      }
      return { typeName: 'POINT', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (isUUID(value)) {
      const verification: (value: any) => value is UUID = (value: any) => isUUID(value)
      return { typeName: 'UUID', typeProtocolMajor: int(1), typeProtocolMinor: int(0), verification }
    }
    if (Array.isArray(value)) {
      const type = this._identifyType(value[0])
      if (!value.map(element => type.verification(element)).every(element => element)) {
        throw newError('Every element of an encrypted array must be of the same property type')
      }
      let major = int(1)
      let minor = int(0)
      if (type.typeProtocolMajor.greaterThan(major) || (type.typeProtocolMajor.equals(major) && type.typeProtocolMinor.greaterThan(minor))) {
        major = type.typeProtocolMajor
        minor = type.typeProtocolMinor
      }
      const verification: (value: any) => boolean = (_: any) => false
      return { typeName: 'LIST', typeProtocolMajor: major, typeProtocolMinor: minor, verification }
    }
    throw newError(`could not identify type of: ${stringify(value)}`)
  }

  private _getProfile (name?: string): { profile: EncryptionProfile, keyManager: EncapsulatedKeyManager } {
    if (name == null) {
      if (this._profiles.size === 1) {
        // @ts-expect-error
        return this._profiles.get(this._profiles.keys().next().value)
      } else {
        throw newError('When using a driver with multiple encryption profiles configured, which encryption profile to use must be explicitly provided')
      }
    } else {
      const profile = this._profiles.get(name)
      if (profile === undefined) {
        throw newError(`Could not find encryption profile with name ${name}`)
      }
      return profile
    }
  }

  private async _getKeyRecord (profile: EncryptionProfile, options: string | { alias?: string, id?: string }): Promise<EncapsulatedKeyRecord> {
    const key = await profile.findKey(options)
    if (key == null) {
      throw newError(`Could not find key with key options: ${stringify(options)}`)
    }
    return key
  }

  private async _decapsulateKey (profile: EncryptionProfile, key: EncapsulatedKeyRecord): Promise<Uint8Array> {
    const encapsulation = key.encapsulation()
    if( key == null || encapsulation == null || !(encapsulation instanceof Uint8Array)) {
      throw newError('Key repository returned a key with invalid encapsulation, ensure your key is correctly stored and retrieved.')
    }
    const decapsulatedKey = await profile.encapsulationService.decapsulate(encapsulation, key.metadata())
    if (decapsulatedKey.length !== 32) {
      throw newError(`Expected decapulated key to be 32 bytes, found ${decapsulatedKey.length}`)
    }
    return decapsulatedKey
  }
}
