'use client';

import { useMemo, useState } from 'react';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import {
  Box,
  Button,
  FormControl,
  Grid,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { toast } from '@/lib/ui/components/Toast';
import { whatsappCloudService } from '@/lib/client/services/whatsappCloudService';
import { parseApiError } from '@/lib/api/parseApiError';
import { useTemplates } from '@/lib/ui/hooks/useTemplates';

const CATEGORIES = ['UTILITY', 'MARKETING', 'AUTHENTICATION'];
const initialForm = { name: '', category: 'UTILITY', language: 'en_US', header: '', headerFormat: 'NONE', body: '', footer: '' };

// Meta rejects templates with {{n}} variables unless an example value is
// supplied for each one (example.body_text / example.header_text) — without
// this, reviewers/automation have no real content to evaluate against.
const countVariables = (text) => {
  const matches = String(text || '').match(/\{\{\d+\}\}/g) || [];
  const numbers = matches.map((token) => Number(token.replace(/\D/g, ''))).filter(Number.isFinite);
  return numbers.length ? Math.max(...numbers) : 0;
};

export default function CreateTemplateForm() {
  const [form, setForm] = useState(initialForm);
  const [bodyExamples, setBodyExamples] = useState([]);
  const [media, setMedia] = useState(null);
  const [headerExample, setHeaderExample] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { refetchTemplates } = useTemplates();

  const bodyVariableCount = useMemo(() => countVariables(form.body), [form.body]);
  const headerHasVariable = useMemo(() => form.headerFormat === 'TEXT' && countVariables(form.header) > 0, [form.header, form.headerFormat]);

  const updateField = (field) => (event) => setForm((prev) => ({ ...prev, [field]: event.target.value }));
  const updateBodyExample = (index) => (event) =>
    setBodyExamples((prev) => {
      const next = [...prev];
      next[index] = event.target.value;
      return next;
    });

  const handleSubmit = async (event) => {
    event.preventDefault();

    if (!form.name.trim() || !form.body.trim()) {
      toast.error('Template name and body are required.');
      return;
    }

    if (bodyVariableCount > 0 && Array.from({ length: bodyVariableCount }).some((_, i) => !bodyExamples[i]?.trim())) {
      toast.error('Provide an example value for every {{variable}} in the body.');
      return;
    }
    if (headerHasVariable && !headerExample.trim()) {
      toast.error('Provide an example value for the {{variable}} in the header.');
      return;
    }

    const mediaHeader = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(form.headerFormat);
    if (mediaHeader && !media) { toast.error('Attach a sample file for Meta approval.'); return; }
    try {
      setIsSubmitting(true);
      const payload = {
        name: form.name.trim(),
        category: form.category,
        language: form.language,
        headerFormat: form.headerFormat,
        header: form.headerFormat === 'TEXT' ? form.header.trim() : '',
        headerExample: headerExample.trim(),
        body: form.body.trim(),
        bodyExamples: bodyExamples.slice(0, bodyVariableCount).map((v) => v.trim()),
        footer: form.footer.trim(),
      };
      if (mediaHeader) {
        const data = new FormData();
        data.append('template', JSON.stringify(payload));
        data.append('media', media);
        await whatsappCloudService.createTemplate(data);
      } else await whatsappCloudService.createTemplate(payload);
      toast.success('Template submitted to Meta for approval.');
      setForm(initialForm);
      setBodyExamples([]);
      setHeaderExample('');
      setMedia(null);
      refetchTemplates();
    } catch (error) {
      toast.error(parseApiError(error, 'Failed to create template.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Box component="form" onSubmit={handleSubmit}>
      <Stack spacing={2}>
        <Box>
          <Typography variant="h6" fontWeight={700}>Create Template</Typography>
          <Typography variant="body2" color="text.secondary">
            Submits a new message template to Meta for approval. Newly created templates start in a
            &quot;Pending&quot; review state and can&apos;t be sent until Meta approves them.
          </Typography>
        </Box>

        <TextField
          label="Template name"
          value={form.name}
          onChange={updateField('name')}
          placeholder="order_confirmation"
          helperText="Lowercase letters, numbers, and underscores only"
          disabled={isSubmitting}
          required
        />

        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <FormControl fullWidth disabled={isSubmitting}>
            <InputLabel id="template-category-label">Category</InputLabel>
            <Select
              labelId="template-category-label"
              label="Category"
              value={form.category}
              onChange={(event) => { updateField('category')(event); if (event.target.value === 'AUTHENTICATION') { setForm((prev) => ({ ...prev, headerFormat: 'NONE' })); setMedia(null); } }}
            >
              {CATEGORIES.map((category) => (
                <MenuItem key={category} value={category}>{category}</MenuItem>
              ))}
            </Select>
          </FormControl>

          <TextField
            fullWidth
            label="Language"
            value={form.language}
            onChange={updateField('language')}
            placeholder="en_US"
            disabled={isSubmitting}
            required
          />
        </Stack>

        <FormControl fullWidth disabled={isSubmitting}>
          <InputLabel id="header-format-label">Header type</InputLabel>
          <Select labelId="header-format-label" label="Header type" value={form.headerFormat}
            onChange={(event) => { updateField('headerFormat')(event); setMedia(null); setHeaderExample(''); }}>
            {['NONE', 'TEXT', ...(form.category === 'AUTHENTICATION' ? [] : ['IMAGE', 'VIDEO', 'DOCUMENT'])].map((format) => <MenuItem key={format} value={format}>{format}</MenuItem>)}
          </Select>
        </FormControl>
        {['IMAGE', 'VIDEO', 'DOCUMENT'].includes(form.headerFormat) && (
          <Stack spacing={1}>
            <Button component="label" variant="outlined" disabled={isSubmitting} sx={{ alignSelf: 'flex-start' }}>
              Attach sample media
              <input hidden type="file" accept={{ IMAGE: 'image/jpeg,image/png', VIDEO: 'video/mp4', DOCUMENT: 'application/pdf' }[form.headerFormat]}
                onChange={(event) => { setMedia(event.target.files?.[0] || null); event.target.value = ''; }} />
            </Button>
            {media && <Stack direction="row" alignItems="center" spacing={1}><Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{media.name}</Typography><Button disabled={isSubmitting} onClick={() => setMedia(null)}>Remove</Button></Stack>}
            <Typography variant="caption" color="text.secondary">Sample for Meta review only. Attach the actual customer file when sending the approved template.</Typography>
          </Stack>
        )}
        {form.headerFormat === 'TEXT' && <TextField
          label="Header (optional)"
          value={form.header}
          onChange={updateField('header')}
          placeholder="Order Confirmed"
          disabled={isSubmitting}
        />}

        {headerHasVariable && (
          <TextField
            label="Example value for header {{1}}"
            value={headerExample}
            onChange={(event) => setHeaderExample(event.target.value)}
            placeholder="Order #12345"
            helperText="Meta requires a realistic example for every variable — templates without one are auto-rejected"
            disabled={isSubmitting}
            required
          />
        )}

        <TextField
          label="Body"
          value={form.body}
          onChange={updateField('body')}
          placeholder="Hi {{1}}, your order #{{2}} has been confirmed."
          helperText="Use {{1}}, {{2}}, ... for variables"
          multiline
          minRows={3}
          disabled={isSubmitting}
          required
        />

        {bodyVariableCount > 0 && (
          <Box>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
              Meta requires a realistic example value for every body variable — templates without one are auto-rejected.
            </Typography>
            <Grid container spacing={1.5}>
              {Array.from({ length: bodyVariableCount }).map((_, index) => (
                <Grid item xs={12} sm={6} key={index}>
                  <TextField
                    fullWidth
                    size="small"
                    label={`Example for {{${index + 1}}}`}
                    value={bodyExamples[index] || ''}
                    onChange={updateBodyExample(index)}
                    disabled={isSubmitting}
                    required
                  />
                </Grid>
              ))}
            </Grid>
          </Box>
        )}

        <TextField
          label="Footer (optional)"
          value={form.footer}
          onChange={updateField('footer')}
          placeholder="Thank you for shopping with us"
          disabled={isSubmitting}
        />

        <Button
          type="submit"
          variant="contained"
          startIcon={<AddRoundedIcon fontSize="small" />}
          disabled={isSubmitting}
          sx={{ alignSelf: 'flex-start' }}
        >
          {isSubmitting ? 'Submitting...' : 'Create Template'}
        </Button>
      </Stack>
    </Box>
  );
}
