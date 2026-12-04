import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireAuth = vi.fn();
const findAccount = vi.fn();
const updateAccount = vi.fn();
const createAudit = vi.fn();
const checkTenantOwner = vi.fn();
const updateTenant = vi.fn();

vi.mock('@/lib/auth/session', () => ({ requireAuth }));
vi.mock('@/lib/db/mongo', () => ({ connectDB: vi.fn() }));
vi.mock('@/lib/models/WhatsAppAccount', () => ({ default: { findOne: findAccount, updateOne: updateAccount } }));
vi.mock('@/lib/models/AuditLog', () => ({ default: { create: createAudit } }));
vi.mock('@/lib/models/Organization', () => ({ default: { exists: checkTenantOwner, updateOne: updateTenant } }));
vi.mock('@/lib/models/User', () => ({ default: {} }));

const { POST } = await import('@/app/api/whatsapp/account/[id]/outbound-pause/route');
const id = 'a'.repeat(24);
const ownerId = 'b'.repeat(24);

function send(body: object) {
  return POST(new NextRequest('https://example.test/outbound-pause', {
    method: 'POST',
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  requireAuth.mockResolvedValue({ id: ownerId, doc: { mobile: '15550001111' } });
  findAccount.mockReturnValue({ select: () => ({ lean: async () => ({ tenantId: 'c'.repeat(24) }) }) });
  updateAccount.mockResolvedValue({ matchedCount: 1 });
  updateTenant.mockResolvedValue({ matchedCount: 1 });
});

describe('outbound pause authorization', () => {
  it('scopes a phone pause to the authenticated account owner', async () => {
    const response = await send({ paused: true, userId: 'caller-controlled' });
    expect(response.status).toBe(200);
    expect(updateAccount).toHaveBeenCalledWith(
      expect.objectContaining({ _id: id, userId: ownerId }),
      expect.objectContaining({ $set: expect.objectContaining({ 'outboundPause.paused': true }) }),
      expect.any(Object)
    );
  });

  it('requires customer ownership to pause all numbers in an organization', async () => {
    checkTenantOwner.mockResolvedValue(null);
    expect((await send({ paused: true, scope: 'customer' })).status).toBe(403);
    expect(updateTenant).not.toHaveBeenCalled();
  });

  it('leaves sends paused if the resume authorization cannot be audited', async () => {
    createAudit.mockRejectedValue(new Error('audit unavailable'));
    expect((await send({ paused: false })).status).toBe(500);
    expect(updateAccount).not.toHaveBeenCalled();
  });
});
