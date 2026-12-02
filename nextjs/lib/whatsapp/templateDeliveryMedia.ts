import axios from 'axios';
import AppError from '../utils/AppError';
import { getGraphApiVersion } from '../config/graphApi';

export async function uploadTemplateDeliveryMedia(account: {accessToken?: string; phoneNumberId?: string; graphVersion?: string}, file: File) {
  const token = String(account.accessToken || '');
  const phone = String(account.phoneNumberId || '');
  const version = getGraphApiVersion();
  if (!token || !/^\d+$/.test(phone)) throw new AppError('WhatsApp media upload requires a connected phone number and token',400);
  const data = new FormData();
  data.append('messaging_product','whatsapp');
  data.append('file',file,file.name);
  data.append('type',file.type);
  try {
    const response = await axios.post(`https://graph.facebook.com/${version}/${phone}/media`,data,{
      headers:{Authorization:`Bearer ${token}`},timeout:60000,maxBodyLength: 20*1024*1024,
    });
    const id = String(response.data?.id || '');
    if (!/^\d+$/.test(id)) throw new AppError('Meta did not return a valid media ID',502);
    return id;
  } catch(error) {
    if (error instanceof AppError) throw error;
    if (axios.isAxiosError(error) && error.response?.status === 401) throw new AppError('WhatsApp media authorization failed; reconnect the account',401);
    throw new AppError('Meta could not upload the attachment. Check the file format and WhatsApp connection.',502);
  }
}
