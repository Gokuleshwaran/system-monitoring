// Dashboard users, read side (E7-3, E7-4): the role of a signed-in user. A disabled profile has no role.
import type { UserRole } from '@smd/shared-types';
import type { Queryable } from '../db/database.js';

export interface ProfileRecord {
  readonly userId: string;
  readonly role: UserRole;
  readonly displayName: string | null;
  readonly disabled: boolean;
}

interface Raw {
  user_id: string;
  role: UserRole;
  display_name: string | null;
  disabled_at: Date | null;
}

export class ProfileRepository {
  constructor(private readonly db: Queryable) {}

  async findByUserId(userId: string): Promise<ProfileRecord | null> {
    const rows = await this.db.query<Raw>(
      'select user_id, role, display_name, disabled_at from app.profiles where user_id = $1::uuid',
      [userId],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          userId: row.user_id,
          role: row.role,
          displayName: row.display_name,
          disabled: row.disabled_at !== null,
        };
  }
}
