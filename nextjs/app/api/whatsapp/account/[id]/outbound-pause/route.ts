import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { connectDB } from '@/lib/db/mongo';
import { errorResponse } from '@/lib/http/errorResponse';
import Organization from '@/lib/models/Organization';
import User from '@/lib/models/User';
import AuditLog from '@/lib/models/AuditLog';
import WhatsAppAccount from '@/lib/models/WhatsAppAccount';
import AppError from '@/lib/utils/AppError';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await connectDB();
    const actor = await requireAuth(req);
    const { id } = await params;
    const body = await req.json().catch(() => null);
    const scope = body?.scope ?? 'phone';
    if (!/^[a-f0-9]{24}$/i.test(id) || typeof body?.paused !== 'boolean' ||
        (scope !== 'phone' && scope !== 'customer')) {
      throw new AppError('A WhatsApp account and pause state are required', 400);
    }

    const filter = { _id: id, userId: actor.id, numberClaimed: true, status: { $ne: 'disconnected' } };
    const account = await WhatsAppAccount.findOne(filter).select('tenantId').lean();
    if (!account) throw new AppError('WhatsApp account not found', 404);

    const tenantId = account.tenantId || null;
    const tenantOwner = { _id: tenantId, mobile: String(actor.doc.mobile || ''), createdVia: 'whatsapp_cloud_signup' };
    if (scope === 'customer' && tenantId &&
        (!tenantOwner.mobile || !await Organization.exists(tenantOwner))) {
      throw new AppError('Only the provisioning owner can change this customer pause', 403);
    }

    // Require an audit record before a resume can enable sends again.
    const audit = {
      userId: actor.id,
      tenantId,
      resource: scope === 'phone' ? 'whatsapp_account' : 'whatsapp_customer',
      resourceId: scope === 'phone' ? id : String(tenantId || actor.id),
      metadata: { scope },
    };
    if (!body.paused) {
      await AuditLog.create({ ...audit, action: 'whatsapp.outbound.resume_authorized' });
    }
    const changedAt = new Date();
    const writeOptions = { writeConcern: { w: 'majority' as const } };
    const customerUpdate = { $set: { whatsappOutboundPaused: body.paused } };
    let result;
    if (scope === 'phone') {
      result = await WhatsAppAccount.updateOne(filter, {
        $set: { 'outboundPause.paused': body.paused, 'outboundPause.actorId': actor.id, 'outboundPause.changedAt': changedAt },
      }, writeOptions);
    } else if (tenantId) {
      result = await Organization.updateOne(tenantOwner, customerUpdate, writeOptions);
    } else {
      result = await User.updateOne({ _id: actor.id, isActive: true }, customerUpdate, writeOptions);
    }
    if (result.matchedCount !== 1) throw new AppError('WhatsApp pause target is unavailable', 409);

    await AuditLog.create({
      ...audit, action: body.paused ? 'whatsapp.outbound.paused' : 'whatsapp.outbound.resumed',
    });
    return NextResponse.json({ success: true, paused: body.paused, scope, changedAt });
  } catch (error) {
    return errorResponse(error, 'Failed to update WhatsApp outbound pause');
  }
}
