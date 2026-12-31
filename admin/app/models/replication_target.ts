import { DateTime } from 'luxon'
import { BaseModel, column, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { ReplicationTargetStage } from '../../types/replication.js'

const toNumber = (value: number | string) => Number(value)
const toNullableNumber = (value: number | string | null) => (value === null ? null : Number(value))

export default class ReplicationTarget extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare session_id: string

  @column()
  declare mac: string

  @column()
  declare hostname: string

  @column()
  declare ip: string | null

  @column()
  declare stage: ReplicationTargetStage

  @column()
  declare message: string | null

  @column({ consume: toNumber })
  declare bytes_done: number

  @column({ consume: toNumber })
  declare bytes_total: number

  @column({ consume: toNullableNumber })
  declare disk_bytes: number | null

  @column({ consume: toNullableNumber })
  declare ram_bytes: number | null

  @column.dateTime()
  declare started_at: DateTime | null

  @column.dateTime()
  declare last_seen_at: DateTime | null

  @column.dateTime()
  declare finished_at: DateTime | null
}
