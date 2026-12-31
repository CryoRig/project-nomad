import { BaseSchema } from '@adonisjs/lucid/schema'

// Replicate: one row per provisioning session on the source box, and one per
// target machine that PXE-booted from it. Kept after a session ends so the
// Replicate page can show a report of what was set up.
export default class extends BaseSchema {
  async up() {
    if (!(await this.schema.hasTable('replication_sessions'))) {
      this.schema.createTable('replication_sessions', (table) => {
        table.string('id', 36).primary()
        table.string('mode', 16).notNullable()
        table.string('status', 16).notNullable()
        table.text('categories').notNullable()
        table.string('preflight_stage', 16).notNullable().defaultTo('pending')
        table.integer('preflight_progress').notNullable().defaultTo(0)
        table.text('preflight_message').nullable()
        table.bigInteger('total_bytes').notNullable().defaultTo(0)
        table.string('end_reason', 255).nullable()
        table.timestamp('started_at').notNullable()
        table.timestamp('ended_at').nullable()
      })
    }

    if (!(await this.schema.hasTable('replication_targets'))) {
      this.schema.createTable('replication_targets', (table) => {
        table.increments('id')
        table
          .string('session_id', 36)
          .notNullable()
          .references('id')
          .inTable('replication_sessions')
          .onDelete('CASCADE')
        table.string('mac', 17).notNullable()
        table.string('hostname', 32).notNullable()
        table.string('ip', 45).nullable()
        table.string('stage', 24).notNullable()
        table.text('message').nullable()
        table.bigInteger('bytes_done').notNullable().defaultTo(0)
        table.bigInteger('bytes_total').notNullable().defaultTo(0)
        table.bigInteger('disk_bytes').nullable()
        table.bigInteger('ram_bytes').nullable()
        table.timestamp('started_at').nullable()
        table.timestamp('last_seen_at').nullable()
        table.timestamp('finished_at').nullable()
        table.unique(['session_id', 'mac'])
        table.index(['hostname'])
      })
    }
  }

  async down() {
    this.schema.dropTableIfExists('replication_targets')
    this.schema.dropTableIfExists('replication_sessions')
  }
}
