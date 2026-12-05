// A /24 that no machine in the local test database uses yet. The integration tests enroll real agents, and one active
// agent per IP means a network reused from an earlier run would be refused, so a test asks for a free one: random,
// then checked against the machine registry (the table owner reads it, smd_api could too).
import type pg from 'pg';

export async function freshNet(owner: pg.Pool): Promise<string> {
  for (;;) {
    const net = `10.${100 + Math.floor(Math.random() * 150)}.${Math.floor(Math.random() * 250)}`;
    const { rowCount } = await owner.query(
      'select 1 from app.machines where ip_address << $1::inet limit 1',
      [`${net}.0/24`],
    );
    if (rowCount === 0) return net;
  }
}
