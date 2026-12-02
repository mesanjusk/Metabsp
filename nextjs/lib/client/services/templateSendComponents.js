export const templateMediaType = (template) => {
  const header = (template?.components || template?.Components || []).find((c) => String(c.type).toUpperCase() === 'HEADER');
  const format = String(header?.format || '').toLowerCase();
  return ['image', 'video', 'document'].includes(format) ? format : '';
};
export function buildTemplateComponentsForSend(template, media) {
  const components = [];
  const type = templateMediaType(template);
  if (type) {
    if (media?.type !== type || (!media?.link && !media?.id)) throw new Error('A matching media attachment is required.');
    components.push({ type: 'header', parameters: [{ type, [type]: { ...(media.id ? { id: media.id } : { link: media.link }), ...(type === 'document' && media.filename ? { filename: media.filename } : {}) } }] });
  }
  const matches = Array.from(String(template?.body || '').matchAll(/\{\{(\d+)\}\}/g), m => Number(m[1]));
  const count = Math.max(0, ...matches);
  const values = template?.parameters || [];
  if (count && Array.from({length: count}, (_, i) => values[i]).some(v => !String(v ?? '').trim())) throw new Error('Enter every template variable before sending.');
  if (count) components.push({type:'body', parameters: values.slice(0,count).map(value => ({type:'text',text:String(value)}))});
  return components;
}
