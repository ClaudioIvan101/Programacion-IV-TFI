import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryCommercialRepositories } from '../../src/infra/memoria/commercialRepositories.js';
import { makeCreateCampaign } from '../../src/domain/campaigns/createCampaign.js';
import { makeCreateUser, DuplicateEmailError } from '../../src/domain/users/createUser.js';
import { makeAddCampaignChannel } from '../../src/domain/capture/addCampaignChannel.js';
import { makeCreateForm } from '../../src/domain/capture/createForm.js';
import { CampaignNotFoundError, DuplicateChannelError } from '../../src/domain/capture/errors.js';

test('casos de uso comerciales funcionan con repositorios compartidos en memoria', async () => {
  const { campaignRepository, captureRepository, userRepository } = createMemoryCommercialRepositories();
  const campaign = await makeCreateCampaign({ campaignRepository })({ name: ' Venta ', objective: ' Casas ' });
  assert.equal(campaign.name, 'Venta');
  const add = makeAddCampaignChannel({ captureRepository });
  await add(campaign.id, 'form');
  await assert.rejects(add(campaign.id, 'form'), DuplicateChannelError);
  await assert.rejects(add('absent', 'form'), CampaignNotFoundError);
  const form = await makeCreateForm({ captureRepository })({ name: ' Contacto ', campaignId: campaign.id });
  assert.deepEqual(await captureRepository.listCampaignChannels(campaign.id), ['form']);
  assert.equal((await captureRepository.getFormById(form.id)).name, 'Contacto');
  const createUser = makeCreateUser({ userRepository, hashPassword: async () => 'hash-falso' });
  const user = await createUser({ name: 'Ana', email: 'ANA@example.test', password: '123456789012', role: 'administrador' });
  assert.equal(user.email, 'ana@example.test');
  assert.equal(user.passwordHash, undefined);
  await assert.rejects(createUser({ name: 'Ana', email: 'ANA@example.test', password: '123456789012', role: 'administrador' }), DuplicateEmailError);
  assert.equal((await userRepository.findCredentialsByEmail(user.email)).passwordHash, 'hash-falso');
});
