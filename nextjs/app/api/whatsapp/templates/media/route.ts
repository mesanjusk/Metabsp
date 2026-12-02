import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db/mongo';
import { requireAuth } from '@/lib/auth/session';
import { errorResponse } from '@/lib/http/errorResponse';
import { checkUserRateLimit } from '@/lib/http/rateLimit';
import { resolveCurrentWhatsAppAccountForUser } from '@/lib/whatsapp/currentAccount';
import { uploadBufferToCloudinary } from '@/lib/services/whatsappMediaService';
import { uploadTemplateDeliveryMedia } from '@/lib/whatsapp/templateDeliveryMedia';
import AppError from '@/lib/utils/AppError';

export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireAuth(req);
    if (!await checkUserRateLimit(user.id, {windowMs: 60000, maxRequests: 15})) throw new AppError('Upload rate limit exceeded', 429);
    const account = await resolveCurrentWhatsAppAccountForUser(user.id);
    if (!account || !('account' in account) || !account.account?._id) throw new AppError('Connect a WhatsApp account first', 400);
    // Use durable HTTPS URLs rather than expiring Meta media IDs for scheduled campaigns.
    const form = await req.formData();
    const file = form.get('file');
    const type = String(form.get('type') || '');
    const rules: Record<string, { mime: string[]; max: number }> = {
      image: {mime:['image/jpeg','image/png'],max:5*1024*1024},
      video: {mime:['video/mp4'],max:16*1024*1024},
      document: {mime:['application/pdf'],max:10*1024*1024},
    };
    const rule = rules[type];
    if (!rule || !(file instanceof File) || !file.size || !rule.mime.includes(file.type) || file.size > rule.max) throw new AppError('Choose JPG/PNG up to 5 MB, MP4 up to 16 MB or PDF up to 10 MB.',400);
    if (form.get('scheduled') !== 'true') {
      const id = await uploadTemplateDeliveryMedia(account, file);
      return NextResponse.json({success:true,data:{type,id,filename:file.name}});
    }
    let uploaded;
    try {
      uploaded = await uploadBufferToCloudinary({buffer:Buffer.from(await file.arrayBuffer()),mimeType:file.type,folder:'whatsapp_template_media'});
    } catch {
      throw new AppError('Scheduled media storage is unavailable. Send now using Meta media upload, or restore the configured Cloudinary account before scheduling.',503);
    }
    const link = String(uploaded?.secure_url || '');
    if (!link.startsWith('https://')) throw new AppError('Media upload did not return a secure link',502);
    return NextResponse.json({success:true,data:{type,link,filename:file.name}});
  } catch(error) { return errorResponse(error,'Failed to upload template attachment'); }
}
