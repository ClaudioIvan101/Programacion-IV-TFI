import { Alert, Button, Group, Stack, Text, Textarea, Title } from '@mantine/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { publicConversation } from './publicCapture.js';

export function PublicConversation({ conversation }) {
  const api = useMemo(() => publicConversation(conversation), [conversation]);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const [humanReview, setHumanReview] = useState(false);
  const operation = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    api.messages(controller.signal).then(setMessages).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [api, revision]);

  async function submit(event) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || pending) return;
    if (operation.current?.content !== content) operation.current = { content, key: crypto.randomUUID() };
    setPending(true);
    setError('');
    try {
      const result = await api.turn(content, operation.current.key);
      setDraft('');
      operation.current = null;
      setHumanReview(result.humanReviewRequired);
      refresh(value => value + 1);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  return <Stack>
    <Group justify="space-between">
      <Title order={2} size="h4">Tu conversación</Title>
      <Button variant="light" onClick={() => refresh(value => value + 1)} disabled={pending}>Actualizar</Button>
    </Group>
    <Stack component="ol" aria-label="Mensajes de la conversación" aria-live="polite" gap="xs">
      {messages.map(({ role, content }, index) => <li key={index}>
        <Text size="sm"><strong>{role === 'lead' ? 'Vos' : 'LeadQual'}</strong> {content}</Text>
      </li>)}
    </Stack>
    {humanReview && <Alert title="Revisión humana">Un operador puede responder en esta conversación.</Alert>}
    {error && <Alert color="red" role="alert">{error}</Alert>}
    <form onSubmit={submit}><Stack>
      <Textarea label="Tu mensaje" value={draft} maxLength={4000} onChange={event => setDraft(event.currentTarget.value)} required disabled={pending} />
      <Button type="submit" loading={pending} disabled={!draft.trim()}>Enviar mensaje</Button>
    </Stack></form>
  </Stack>;
}
