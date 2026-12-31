import { DateTime } from 'luxon'
import { BaseModel, column, hasMany, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { HasMany } from '@adonisjs/lucid/types/relations'
import ReplicationTarget from '#models/replication_target'
import type { ReplicationCategoryId, ReplicationMode } from '../../types/replication.js'

export default class ReplicationSession extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()

  @column({ isPrimary: true })
  declare id: string

  @column()
  declare mode: ReplicationMode

  @column()
  declare status: 'preparing' | 'active' | 'ended'

  @column({
    consume: (value: string) => (typeof value === 'string' ? JSON.parse(value) : value),
    prepare: (value: ReplicationCategoryId[]) => JSON.stringify(value),
  })
  declare categories: ReplicationCategoryId[]

  @column()
  declare preflight_stage: 'pending' | 'running' | 'done' | 'error'

  @column()
  declare preflight_progress: number

  @column()
  declare preflight_message: string | null

  @column({ consume: (value: number | string) => Number(value) })
  declare total_bytes: number

  @column()
  declare end_reason: string | null

  @column.dateTime()
  declare started_at: DateTime

  @column.dateTime()
  declare ended_at: DateTime | null

  @hasMany(() => ReplicationTarget, { foreignKey: 'session_id' })
  declare targets: HasMany<typeof ReplicationTarget>
}
