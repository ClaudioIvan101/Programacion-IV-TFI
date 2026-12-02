import { Alert, Button, Loader, Paper, Stack, Text, Textarea, TextInput, Title } from '@mantine/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PublicConversation } from './PublicConversation.jsx';
import { publicCapture } from './publicCapture.js';
import { isValidEmail, isValidPhone } from '../chat/leadContact.js';
import { ApiRouteGuide } from '../api-guide/ApiRouteGuide.jsx';
import { screenApiRoutes } from '../api-guide/screenApiRoutes.js';
import '../auth/auth.css';

export function PublicForm({ formId }) {
  const api = useMemo(() => formId ? publicCapture(formId) : null, [formId]);
  const [form, setForm] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const sessionKey = 'leadqual-public:' + formId;
  const [conversation, setConversation] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(sessionKey));
      return saved?.expiresAt && Date.parse(saved.expiresAt) > Date.now() ? saved : null;
    } catch { return null; }
  });
  const [sent, setSent] = useState(false);
  const operation = useRef(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api) return undefined;
    const controller = new AbortController();
    api.load(controller.signal).then((value) => {
      if (!controller.signal.aborted) setForm(value);
    }).catch((error) => {
      if (!controller.signal.aborted) setLoadError(error.message);
    });
    return () => controller.abort();
  }, [api]);

  async function submit(event) {
    event.preventDefault();
    if (busy || sent || conversation) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const name = String(fields.name ?? '').trim();
    const email = String(fields.email ?? '').trim();
    const phone = String(fields.phone ?? '').trim();
    if (name.length < 2) {
      setSubmitError('Ingresá tu nombre completo (al menos 2 caracteres).');
      return;
    }
    if (!email && !phone) {
      setSubmitError('Ingresá un correo electrónico o un número de teléfono.');
      return;
    }
    if (email && !isValidEmail(email)) {
      setSubmitError('Ingresá un correo electrónico válido.');
      return;
    }
    if (phone && !isValidPhone(phone)) {
      setSubmitError('Ingresá un teléfono válido (entre 7 y 15 dígitos).');
      return;
    }
    setBusy(true);
    setSubmitError('');
    try {
      const serialized = JSON.stringify(fields);
      if (operation.current?.serialized !== serialized) operation.current = { serialized, key: crypto.randomUUID() };
      const opened = await api.submit(fields, operation.current.key);
      if (opened) {
        setConversation(opened);
        try { sessionStorage.setItem(sessionKey, JSON.stringify(opened)); } catch { /* storage may be disabled */ }
      }
      setSent(true);
    } catch (error) {
      setSubmitError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <main className="auth-shell">
    <Paper className="auth-panel" radius="md" withBorder aria-labelledby="public-form-title">
      <Stack gap="lg">
        <div>
          <Text className="auth-label" size="xs" fw={700}>LEADQUAL · CONSULTA INMOBILIARIA</Text>
          <Title id="public-form-title" order={1}>{form?.name ?? 'Formulario de consulta'}</Title>
          <Text size="sm" c="dimmed" mt="xs">Complete sus datos para enviar una consulta.</Text>
        </div>
        {!form && (loadError || !api
          ? <Alert color="red" role="alert">{loadError || 'El enlace no es válido.'}</Alert>
          : <Loader size="sm" aria-label="Cargando formulario" />)}
        {conversation && <PublicConversation conversation={conversation} />}
        {sent && !conversation && <Alert color="green" role="status" title="Consulta recibida">Gracias por enviar sus datos.</Alert>}
        {form && !sent && !conversation && <form onSubmit={submit}>
          <Stack gap="sm">
            <TextInput name="name" label="Nombre" autoComplete="name" required maxLength={120} />
            <TextInput name="email" label="Correo electrónico" type="email" autoComplete="email" maxLength={254} />
            <TextInput name="phone" label="Teléfono" type="tel" autoComplete="tel" maxLength={40} />
            <Text size="xs" c="dimmed">Ingrese al menos un correo o teléfono.</Text>
            <Textarea name="needs" label="¿Qué está buscando?" maxLength={2000} minRows={3} />
            {submitError && <Alert color="red" role="alert">{submitError}</Alert>}
            <Button type="submit" loading={busy}>Enviar consulta</Button>
          </Stack>
        </form>}
      </Stack>
      <ApiRouteGuide routes={screenApiRoutes.formulario} />
    </Paper>
  </main>;
}
