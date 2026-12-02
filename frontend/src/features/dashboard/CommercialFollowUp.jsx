import { Alert, Button, Group, Paper, Stack, Table, Text, Textarea, TextInput, Title } from '@mantine/core';
import { useEffect, useState } from 'react';
import { leadRoute } from '../workspace/workspaceRoute.js';

const stages = { conversed: 'Conversaron', qualified: 'Calificados', assigned: 'Derivados', contacted: 'Contactados' };
const percent = new Intl.NumberFormat('es-AR', { style: 'percent', maximumFractionDigits: 1 });
const date = value => value.toISOString().slice(0, 10);

export function CommercialFollowUp({ api, campaignId, revision }) {
  const [from, setFrom] = useState(() => date(new Date(Date.now() - 30 * 86_400_000)));
  const [to, setTo] = useState(() => date(new Date()));
  const [metrics, setMetrics] = useState(null);
  const [reviews, setReviews] = useState(null);
  const [selected, setSelected] = useState(null);
  const [response, setResponse] = useState('');
  const [sending, setSending] = useState(false);
  const [metricsError, setMetricsError] = useState('');
  const [reviewError, setReviewError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setMetricsError('');
    if (!from || !to) setMetrics(null);
    else api.conversions({ from, to, campaignId }, controller.signal).then(rows => {
      if (!controller.signal.aborted) setMetrics(rows);
    }).catch(error => {
      if (!controller.signal.aborted) { setMetrics(null); setMetricsError(error.message); }
    });
    return () => controller.abort();
  }, [api, from, to, campaignId, revision]);

  useEffect(() => {
    const controller = new AbortController();
    api.pendingReviews(controller.signal).then(rows => {
      if (!controller.signal.aborted) setReviews(rows);
    }).catch(error => {
      if (!controller.signal.aborted) setReviewError(error.message);
    });
    return () => controller.abort();
  }, [api, revision]);

  async function resolve(event) {
    event.preventDefault();
    if (sending || !response.trim() || !selected) return;
    setSending(true);
    setReviewError('');
    try {
      await api.resolveReview(selected, response);
      setReviews(current => current.filter(item => item.id !== selected));
      setSelected(null);
      setResponse('');
    } catch (error) {
      setReviewError(error.message);
    } finally {
      setSending(false);
    }
  }

  return <>
    <Paper className="dashboard-panel" withBorder p="md"><Stack>
      <Title order={2} size="h4">Conversión por campaña</Title>
      <Group>
        <TextInput type="date" label="Desde (UTC)" value={from} onChange={event => setFrom(event.currentTarget.value)} />
        <TextInput type="date" label="Hasta (UTC)" value={to} onChange={event => setTo(event.currentTarget.value)} />
      </Group>
      <Text size="sm">Porcentaje sobre los interesados captados en el período seleccionado.</Text>
      {metricsError && <Alert color="red">{metricsError}</Alert>}
      {metrics?.length === 0 && <Text>Sin captaciones en este período.</Text>}
      {metrics?.length > 0 && <Table.ScrollContainer minWidth={650}><Table>
        <Table.Thead><Table.Tr><Table.Th>Campaña</Table.Th><Table.Th>Captados</Table.Th>
          {Object.values(stages).map(label => <Table.Th key={label}>{label}</Table.Th>)}</Table.Tr></Table.Thead>
        <Table.Tbody>{metrics.map(row => <Table.Tr key={row.campaignId ?? 'sin-campana'}>
          <Table.Td>{row.campaignName ?? 'Sin campaña'}</Table.Td><Table.Td>{row.captured}</Table.Td>
          {Object.keys(stages).map(stage => <Table.Td key={stage}>{row[stage]} ({percent.format(row.conversion[stage])})</Table.Td>)}
        </Table.Tr>)}</Table.Tbody>
      </Table></Table.ScrollContainer>}
    </Stack></Paper>
    <Paper className="dashboard-panel" withBorder p="md"><Stack>
      <Title order={2} size="h4">Revisión humana</Title>
      {reviewError && <Alert color="red">{reviewError}</Alert>}
      {reviews?.length === 0 && <Text>Sin conversaciones pendientes.</Text>}
      {reviews?.map(review => <Group key={review.id}>
        <Text>{review.leadName ?? 'Interesado'}</Text>
        <Button component="a" variant="light" size="compact-sm" href={leadRoute('chat', review.leadId)}>Ver conversación</Button>
        <Button size="compact-sm" onClick={() => { setSelected(review.id); setResponse(''); }} disabled={sending}>Responder</Button>
      </Group>)}
      {selected && <form onSubmit={resolve}><Stack>
        <Textarea label="Respuesta al interesado" value={response} onChange={event => setResponse(event.currentTarget.value)} required maxLength={2000} disabled={sending} />
        <Button type="submit" loading={sending}>Enviar respuesta y resolver</Button>
      </Stack></form>}
    </Stack></Paper>
  </>;
}
