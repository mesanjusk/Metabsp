import { describe, it, expect, vi } from 'vitest';
import axios from 'axios';
import { buildTemplateComponents, validateTemplateMedia, uploadTemplateSample } from '@/lib/whatsapp/templates';

const body = { name: 'design_approval', category: 'UTILITY', body: 'Your proof is ready.' };
describe('template media headers', () => {
  it.each(['IMAGE', 'VIDEO', 'DOCUMENT'])('builds %s review header', (format) => {
    expect(buildTemplateComponents({ ...body, headerFormat: format, headerHandle: 'sample-handle' }).components[0]).toEqual({
      type: 'HEADER', format, example: { header_handle: ['sample-handle'] },
    });
  });
  it('preserves legacy text headers', () => {
    expect(buildTemplateComponents({ ...body, header: 'Proof' }).components).toContainEqual({type: 'HEADER', format: 'TEXT', text: 'Proof'});
  });
  it('rejects missing handles and authentication media', () => {
    expect(() => buildTemplateComponents({ ...body, headerFormat: 'IMAGE' })).toThrow(/attachment/i);
    expect(() => buildTemplateComponents({ ...body, category: 'AUTHENTICATION', headerFormat: 'IMAGE', headerHandle: 'h' })).toThrow(/authentication/i);
  });
  it('validates media format and size', () => {
    expect(() => validateTemplateMedia({ ...body, headerFormat: 'IMAGE' }, new File(['x'], 'sample.png', { type: 'image/png' }))).not.toThrow();
    expect(() => validateTemplateMedia({ ...body, headerFormat: 'IMAGE' }, new File(['x'], 'sample.pdf', { type: 'application/pdf' }))).toThrow();
    expect(() => validateTemplateMedia({ ...body, headerFormat: 'IMAGE' }, new File([new Uint8Array(5*1024*1024+1)], 'large.png', { type: 'image/png' }))).toThrow();
  });
  it('uploads bytes via app-scoped resumable upload and returns review handle', async () => {
    vi.stubEnv('META_APP_ID', '1234');
    const post = vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { id: 'upload:session' } }).mockResolvedValueOnce({ data: { h: 'review-handle' } });
    try {
      const file = new File(['sample'], 'sample.png', { type: 'image/png' });
      await expect(uploadTemplateSample({ wabaId: '1', accessToken: 'token' }, file)).resolves.toBe('review-handle');
      expect(post.mock.calls[0][0]).toContain('/1234/uploads');
      expect(post.mock.calls[1][2]?.headers?.file_offset).toBe('0');
      expect(Buffer.isBuffer(post.mock.calls[1][1])).toBe(true);
    } finally { post.mockRestore(); vi.unstubAllEnvs(); }
  });
});
