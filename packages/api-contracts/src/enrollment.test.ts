import { describe, expect, it } from 'vitest';
import {
  AGENT_ID_HEADER,
  DEFAULT_AGENT_CONFIG,
  ENROLL_OUTCOMES,
  IP_CHANGE_POLICY,
  REVOKED_CREDENTIAL_OUTCOME,
  agentItemSchema,
  createProblem,
  enrollContract,
  enrollRequestSchema,
  enrollResponseSchema,
  enrollmentTokenItemSchema,
  issueTokenContract,
  issueTokenRequestSchema,
  issueTokenResponseSchema,
  listAgentsContract,
  listTokensContract,
  listTokensResponseSchema,
  revokeAgentContract,
  revokeTokenContract,
  rotateCredentialContract,
  rotateCredentialResponseSchema,
} from './index.js';

const UUID = '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11';
const NOW = '2026-12-03T10:15:30.123Z';
const SECRET_TOKEN = 'tok_test_not_a_real_secret_value';
const SECRET_CREDENTIAL = 'cred_test_not_a_real_secret_value';

const enrollRequest = (extra: Record<string, unknown> = {}) => ({
  enrollment_token: SECRET_TOKEN,
  reported_ip: '10.0.0.11',
  agent_version: '0.1.0',
  os_family: 'linux',
  ...extra,
});

const tokenItem = {
  id: UUID,
  label: 'rack 4',
  bound_cidr: '10.20.0.0/16',
  created_at: NOW,
  expires_at: NOW,
  used_at: null,
  used_by_agent_id: null,
  status: 'valid',
  created_by: { user_id: UUID, display_name: 'Admin' },
};

describe('A1 enroll', () => {
  it('is an enrollment-token POST under /api/v1/agent', () => {
    expect(enrollContract.method).toBe('POST');
    expect(enrollContract.path).toBe('/api/v1/agent/enroll');
    expect(enrollContract.auth).toBe('enrollment_token');
    expect(AGENT_ID_HEADER).toBe('X-Agent-Id');
  });

  it('accepts a valid request with and without host metadata', () => {
    expect(enrollRequestSchema.safeParse(enrollRequest()).success).toBe(true);
    expect(
      enrollRequestSchema.safeParse(
        enrollRequest({
          hostname: 'web-01',
          os_version: 'Ubuntu 24.04',
          arch: 'x64',
          cpu_model: 'x',
          cpu_logical_cores: 8,
          ram_total_bytes: 17179869184,
          is_vm: false,
        }),
      ).success,
    ).toBe(true);
  });

  it('validates the reported IP and the OS family', () => {
    for (const bad of [
      { reported_ip: '127.0.0.1' },
      { reported_ip: '::1' },
      { reported_ip: '10.0.0.011' },
      { os_family: 'macos' },
      { cpu_logical_cores: 0 },
      { enrollment_token: '' },
    ]) {
      expect(enrollRequestSchema.safeParse(enrollRequest(bad)).success).toBe(
        false,
      );
    }
  });

  // AC1
  it('returns agent_id and the credential in the response, which is non-recoverable', () => {
    const ok = enrollResponseSchema.safeParse({
      agent_id: UUID,
      credential: SECRET_CREDENTIAL,
      machine_ip: '10.0.0.11',
      server_time: NOW,
      config_version: 1,
      config: DEFAULT_AGENT_CONFIG,
    });
    expect(ok.success).toBe(true);
    // The credential is issued only here (A1) and in M6; no listing shape has a credential field.
    expect(Object.keys(agentItemSchema.shape)).not.toContain('credential');
    expect(Object.keys(enrollmentTokenItemSchema.shape)).not.toContain('token');
  });

  // AC2
  it('answers a used or expired token with specific non-retryable outcomes', () => {
    const byCode = Object.fromEntries(ENROLL_OUTCOMES.map((o) => [o.code, o]));
    expect(byCode['enrollment_token_used']).toMatchObject({
      status: 409,
      retryable: false,
    });
    expect(byCode['enrollment_token_expired']).toMatchObject({
      status: 410,
      retryable: false,
    });
    expect(byCode['enrollment_token_invalid']).toMatchObject({
      status: 401,
      retryable: false,
    });
  });

  // AC3
  it('answers an IP held by another active agent with an audited conflict', () => {
    const outcome = ENROLL_OUTCOMES.find(
      (o) => o.code === 'ip_already_claimed',
    );
    expect(outcome).toMatchObject({ status: 409, audited: true });
  });

  // AC4
  it('answers a revoked credential with a non-retryable 401', () => {
    expect(REVOKED_CREDENTIAL_OUTCOME).toMatchObject({
      code: 'credential_revoked',
      status: 401,
      retryable: false,
    });
  });

  // AC5
  it('states that a new IP creates a new machine record and leaves the old one unchanged', () => {
    expect(IP_CHANGE_POLICY).toMatchObject({
      createsNewMachineRecord: true,
      oldMachineRecordChanged: false,
      migratesHistory: false,
      audited: true,
    });
  });

  // AC6
  it('never echoes a token or credential in an error or a request-level problem', () => {
    for (const code of [
      'enrollment_token_invalid',
      'enrollment_token_used',
      'enrollment_token_expired',
      'credential_revoked',
      'credential_invalid',
    ] as const) {
      const problem = createProblem({
        code,
        requestId: 'r1',
        instance: '/api/v1/agent/enroll',
        detail: `token ${SECRET_TOKEN} credential ${SECRET_CREDENTIAL}`,
      });
      const text = JSON.stringify(problem);
      expect(text).not.toContain(SECRET_TOKEN);
      expect(text).not.toContain(SECRET_CREDENTIAL);
    }
  });

  it('rejects machine_id and unknown fields', () => {
    for (const field of ['machine_id', 'agent_id', 'credential']) {
      expect(
        enrollRequestSchema.safeParse(enrollRequest({ [field]: UUID })).success,
      ).toBe(false);
    }
    expect(Object.keys(enrollResponseSchema.shape)).not.toContain('machine_id');
  });
});

describe('M1 to M6 admin contracts', () => {
  // AC7
  it('require the admin role and a dashboard session (the viewer is denied)', () => {
    for (const contract of [
      issueTokenContract,
      listTokensContract,
      revokeTokenContract,
      listAgentsContract,
      revokeAgentContract,
      rotateCredentialContract,
    ]) {
      expect(contract.auth).toBe('session');
      expect(contract.roles).toEqual(['admin']);
      expect(contract.roles).not.toContain('viewer');
    }
  });

  it('use the approved paths and methods', () => {
    expect([
      [issueTokenContract.method, issueTokenContract.path],
      [listTokensContract.method, listTokensContract.path],
      [revokeTokenContract.method, revokeTokenContract.path],
      [listAgentsContract.method, listAgentsContract.path],
      [revokeAgentContract.method, revokeAgentContract.path],
      [rotateCredentialContract.method, rotateCredentialContract.path],
    ]).toEqual([
      ['POST', '/api/v1/admin/enrollment-tokens'],
      ['GET', '/api/v1/admin/enrollment-tokens'],
      ['POST', '/api/v1/admin/enrollment-tokens/{id}/revoke'],
      ['GET', '/api/v1/admin/agents'],
      ['POST', '/api/v1/machines/{ip}/agent/revoke'],
      ['POST', '/api/v1/machines/{ip}/agent/rotate-credential'],
    ]);
  });

  it('M1 bounds the token lifetime and label and returns the token once', () => {
    const cidr = { bound_cidr: '10.20.0.0/16' };
    expect(issueTokenRequestSchema.parse(cidr).expires_in_hours).toBe(24);
    expect(
      issueTokenRequestSchema.safeParse({ ...cidr, expires_in_hours: 0 })
        .success,
    ).toBe(false);
    expect(
      issueTokenRequestSchema.safeParse({ ...cidr, expires_in_hours: 169 })
        .success,
    ).toBe(false);
    expect(
      issueTokenRequestSchema.safeParse({ ...cidr, expires_in_hours: 168 })
        .success,
    ).toBe(true);
    expect(
      issueTokenRequestSchema.safeParse({ ...cidr, label: 'x'.repeat(101) })
        .success,
    ).toBe(false);
    // There is no "any network": the bound is required, IPv4, /8 to /32, no host bits.
    expect(issueTokenRequestSchema.safeParse({}).success).toBe(false);
    for (const bad of [
      '0.0.0.0/0',
      '10.0.0.0/7',
      '10.0.0.5/24',
      '10.0.0.0',
      '2001:db8::/32',
      '10.0.0.0/33',
    ]) {
      expect(
        issueTokenRequestSchema.safeParse({ bound_cidr: bad }).success,
        bad,
      ).toBe(false);
    }
    expect(
      issueTokenResponseSchema.safeParse({
        id: UUID,
        token: SECRET_TOKEN,
        expires_at: NOW,
        label: null,
        bound_cidr: '10.20.0.0/16',
        created_at: NOW,
      }).success,
    ).toBe(true);
  });

  it('M2 lists tokens without the token itself and pages with a cursor', () => {
    expect(enrollmentTokenItemSchema.safeParse(tokenItem).success).toBe(true);
    expect(
      enrollmentTokenItemSchema.safeParse({ ...tokenItem, token: SECRET_TOKEN })
        .success,
    ).toBe(false);
    expect(
      listTokensResponseSchema.safeParse({
        items: [tokenItem],
        next_cursor: null,
      }).success,
    ).toBe(true);
    expect(listTokensContract.request?.safeParse({ limit: 201 }).success).toBe(
      false,
    );
    expect(
      listTokensContract.request?.safeParse({ status: 'revoked' }).success,
    ).toBe(false);
  });

  it('M4 to M6 shapes: agent_id is an attribute, never a machine key; rotate returns the credential once', () => {
    expect(
      agentItemSchema.safeParse({
        agent_id: UUID,
        status: 'active',
        enrolled_at: NOW,
        credential_rotated_at: null,
        revoked_at: null,
        agent_version: '0.1.0',
        last_seen_at: NOW,
        machine_ip: '10.0.0.11',
        bound_cidr: '10.0.0.0/24',
        rotation: 'none',
      }).success,
    ).toBe(true);
    expect(
      rotateCredentialResponseSchema.safeParse({
        agent_id: UUID,
        credential: SECRET_CREDENTIAL,
        credential_rotated_at: NOW,
      }).success,
    ).toBe(true);
    expect(revokeAgentContract.path).not.toContain('agent_id');
    expect(rotateCredentialContract.path).not.toContain('agent_id');
  });
});
