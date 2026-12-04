import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db/mongo';
import { requireAuth } from '@/lib/auth/session';
import { errorResponse } from '@/lib/http/errorResponse';
import WhatsAppAccount from '@/lib/models/WhatsAppAccount';
import { sanitizeAccount } from '@/lib/whatsapp/connect';
import AppError from '@/lib/utils/AppError';

// Ported from backend/src/controllers/whatsappController.js's activateAccount.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await connectDB();
    const authed = await requireAuth(req);
    const { id } = await params;

    const account: any = await WhatsAppAccount.findOne({ _id: id, userId: authed.id });
    if (!account) throw new AppError('Account not found', 404);

    if (account.status === 'disconnected' || !account.numberClaimed) {
      throw new AppError('Reconnect the WhatsApp number before selecting it.', 409);
    }

    await WhatsAppAccount.updateMany({ userId: authed.id, _id: { $ne: account._id } }, { $set: { isActive: false } });

    let updated;
    try {
      updated = await WhatsAppAccount.findOneAndUpdate(
        { _id: account._id, userId: authed.id, status: { $ne: 'disconnected' }, numberClaimed: true },
        { $set: { isActive: true } },
        { new: true }
      );
    } catch (error: any) {
      if (error?.code === 11000) {
        throw new AppError('This WhatsApp number is already connected to a different account.', 409);
      }
      throw error;
    }

    if (!updated) throw new AppError('Account not found', 404);

    return NextResponse.json({ success: true, data: sanitizeAccount(updated) });
  } catch (error) {
    return errorResponse(error, 'Failed to activate account');
  }
}
