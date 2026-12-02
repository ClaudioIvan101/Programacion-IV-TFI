import { Alert, Button, Group, Paper, Stack, Text, Title } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';

const terminal = new Set(['completed', 'completed_with_failures', 'failed']);

export function RequalificationJob({ api, version }) {
  const [job, setJob] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef(null);
  const jobId = job?.id;
  const running = Boolean(jobId && !terminal.has(job.status));

  useEffect(() => {
    if (!running) return undefined;
    const controller = new AbortController();
    let timer;
    const poll = async () => {
      try {
        const next = await api.requalification(jobId, controller.signal);
        if (controller.signal.aborted) return;
        setJob(next);
        setError('');
        if (terminal.has(next.status)) return;
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(failure.message);
      }
      timer = setTimeout(poll, 2000);
    };
    timer = setTimeout(poll, 2000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api, jobId, running]);

  async function start() {
    if (!version || sending || running) return;
    if (operation.current?.version !== version) operation.current = { version, key: crypto.randomUUID() };
    setSending(true);
    setError('');
    try {
      setJob(await api.enqueueRequalification(version, operation.current.key));
      operation.current = null;
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSending(false);
    }
  }

  return <Paper className="rules-card" withBorder><Stack gap="xs">
    <Group justify="space-between">
      <Title order={2} size="h4">Recalificar el histórico</Title>
      <Button variant="light" loading={sending} disabled={!version || running} onClick={start}>Encolar recalificación</Button>
    </Group>
    {!version && <Text size="sm">Activá una versión de reglas para iniciar el lote.</Text>}
    {job && <Text size="sm" role="status">
      Regla v{job.ruleSetVersion} · {job.progress.completed} de {job.totalTasks} completados · {job.progress.failed} fallidos
      {running ? ' · En curso' : ' · Finalizado'}
    </Text>}
    {error && <Alert color="red" role="alert">{error}</Alert>}
  </Stack></Paper>;
}
