import { randomUUID } from 'node:crypto';
import { DuplicateEmailError } from '../../domain/users/createUser.js';
import { CampaignNotFoundError, DuplicateChannelError } from '../../domain/capture/errors.js';
import { createMemoryLeadRepositories } from './leadRepositories.js';

// Almacén compartido por los adaptadores, independiente de Express y PostgreSQL.
export function createMemoryCommercialRepositories() {
  const campaigns = new Map();
  const users = new Map();
  const channels = new Map();
  const forms = new Map();
  const leads = new Map();
  const conversations = new Map();
  const messages = new Map();
  const assignments = new Map();
  const ruleSets = new Map();
  const qualifications = new Map();
  const copy = (value) => value == null ? null : structuredClone(value);
  const publicUser = ({ passwordHash, ...user }) => copy(user);
  const compareDateId = (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

  const campaignRepository = {
    async create(data) {
      const now = new Date();
      const row = { id: randomUUID(), ...data, startDate: data.startDate == null ? null : new Date(data.startDate), endDate: data.endDate == null ? null : new Date(data.endDate), createdAt: now, updatedAt: now };
      campaigns.set(row.id, row);
      return copy(row);
    },
    async list({ limit, offset }) {
      const rows = [...campaigns.values()].sort((a, b) => b.id.localeCompare(a.id));
      return { items: copy(rows.slice(offset, offset + limit)), total: rows.length };
    },
    async findById(id) { return copy(campaigns.get(id)); },
  };
  const userRepository = {
    async create({ name, email, passwordHash, role }) {
      if ([...users.values()].some((user) => user.email.toLowerCase() === email.toLowerCase())) throw new DuplicateEmailError('El correo ya está registrado.');
      const now = new Date();
      const user = { id: randomUUID(), name, email, passwordHash, role, status: 'active', createdAt: now, updatedAt: now };
      users.set(user.id, user);
      return publicUser(user);
    },
    async list() { return [...users.values()].sort(compareDateId).map(publicUser); },
    async findById(id) { const user = users.get(id); return user ? publicUser(user) : null; },
    async findCredentialsByEmail(email) {
      const user = [...users.values()].find((entry) => entry.email.toLowerCase() === email);
      return user ? { id: user.id, status: user.status, passwordHash: user.passwordHash } : null;
    },
  };
  const captureRepository = {
    async addCampaignChannel(campaignId, channel) {
      if (!campaigns.has(campaignId)) throw new CampaignNotFoundError();
      if (!['form', 'simulated_messaging'].includes(channel)) {
        const error = new Error('Canal inválido.'); error.code = '23514'; throw error;
      }
      const existing = channels.get(campaignId) ?? new Set();
      if (existing.has(channel)) throw new DuplicateChannelError();
      existing.add(channel); channels.set(campaignId, existing);
      return { campaignId, channel };
    },
    async listCampaignChannels(id) { return campaigns.has(id) ? [...(channels.get(id) ?? [])].sort() : null; },
    async createForm({ name, campaignId }) {
      campaignId ??= null;
      if (campaignId !== null && !campaigns.has(campaignId)) throw new CampaignNotFoundError();
      const form = { id: randomUUID(), name, campaignId, createdAt: new Date() };
      forms.set(form.id, form); return copy(form);
    },
    async listCampaignForms(id) {
      if (!campaigns.has(id)) return null;
      return copy([...forms.values()].filter((form) => form.campaignId === id).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)));
    },
    async listForms() { return copy([...forms.values()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))); },
    async getFormById(id) { return copy(forms.get(id)); },
  };
  return { campaignRepository, userRepository, captureRepository, ...createMemoryLeadRepositories({ campaigns, users, channels, forms, leads, conversations, messages, assignments, ruleSets, qualifications }) };
}
