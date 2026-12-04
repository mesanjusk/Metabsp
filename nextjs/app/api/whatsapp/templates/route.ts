import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db/mongo';
import { requireAuth } from '@/lib/auth/session';
import { errorResponse } from '@/lib/http/errorResponse';
import { resolveCurrentWhatsAppAccountForUser } from '@/lib/whatsapp/currentAccount';
import { listTemplates, createTemplate, uploadTemplateSample, validateTemplateMedia } from '@/lib/whatsapp/templates';
import { loadWhatsAppSender, outboundAccountBinding } from '@/lib/services/whatsappAccountService';
import { reserveWhatsAppSendQuota } from '@/lib/whatsapp/outboundQuota';
import AppError from '@/lib/utils/AppError';
import { recordAuditEvent } from '@/lib/services/auditLogService';

// Ported from backend/src/controllers/whatsappController.js's getTemplates /
// createTemplate. The account is resolved from the authenticated user, never
// from a client-supplied id, so a caller can only ever read or create
// templates on the WABA they actually connected.

export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const authed = await requireAuth(req);
    const accountContext = await resolveCurrentWhatsAppAccountForUser(authed.id);
    const templates = await listTemplates(accountContext);
    return NextResponse.json({ success: true, templates });
  } catch (error) {
    return errorResponse(error, 'Failed to load WhatsApp templates');
  }
}

export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const authed = await requireAuth(req);
    const selected = await resolveCurrentWhatsAppAccountForUser(authed.id);
    if (!selected || !('account' in selected) || !selected.account?._id) {
      throw new AppError('Connect a WhatsApp sender before creating a template', 403);
    }
    const accountId = String(selected.account._id);
    const accountContext = await loadWhatsAppSender(authed.id, accountId);
    if (String(accountContext.account.userId) !== authed.id || !accountContext.wabaId) {
      throw new AppError('Only the connected account owner may create templates', 403);
    }
    await reserveWhatsAppSendQuota({
      tenantId: String(accountContext.account.tenantId || accountContext.account.userId),
      phoneNumberId: accountContext.phoneNumberId,
      action: 'template_create',
    });

    let body: any;
    if (req.headers.get('content-type')?.includes('multipart/form-data')) {
      const form = await req.formData();
      body = JSON.parse(String(form.get('template') || '{}'));
      const media = form.get('media');
      validateTemplateMedia(body, media);
      body.headerHandle = await uploadTemplateSample(accountContext, media as File);
    } else {
      body = await req.json().catch(() => ({}));
      // Handles must originate from the authenticated server-side upload.
      delete body.headerHandle;
    }

    const latest = await loadWhatsAppSender(authed.id, accountId);
    if (outboundAccountBinding(latest) !== outboundAccountBinding(accountContext)) {
      throw new AppError('WhatsApp sender changed. Review the template and try again.', 409);
    }
    const { data, name, category } = await createTemplate(latest, body);

    recordAuditEvent({
      req: req as any,
      userId: authed.id,
      action: 'whatsapp_template.create',
      resource: 'whatsapp_template',
      metadata: { name, category },
    });

    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (error) {
    return errorResponse(error, 'Failed to create WhatsApp template');
  }
}
