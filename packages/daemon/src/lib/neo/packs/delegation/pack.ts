import superpipe, { type PipelineAPI } from 'superpipe';
import { NEO_PACK_DELEGATION_INSTRUCTIONS, NEO_PACK_DELEGATION_WORKER } from '@hyperneo/prompts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { NeoPack, NeoPackBrief, NeoPackPreferenceDeclaration } from '../../pack-contract.ts';
import { getNeoPackPreference } from '../../preferences.ts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../../../desktop/worker-profile.ts';

function preference(
  label: readonly [string, string],
  question: readonly [string, string],
  choices: Record<string, readonly [string, string, string]>
) {
  const entries = Object.entries(choices);
  const values = Object.keys(choices);
  const declaration: NeoPackPreferenceDeclaration = {
    label: { en: label[0], 'zh-Hans': label[1] },
    question: { en: question[0], 'zh-Hans': question[1] },
    valueLabels: Object.fromEntries(
      entries.map(([value, [en, zh]]) => [value, { en, 'zh-Hans': zh }])
    ),
    scope: 'global',
    type: { kind: 'enum', values },
    default: values[0],
    ask: question[0],
  };
  const desktopGuide = entries.map(([value, [, , guide]]) => `${value}: ${guide}`).join(' ');
  return { declaration, desktopGuide };
}

const definitions = {
  signIn: preference(
    ['Signing in', '登录账号'],
    ["Who should sign in to the user's accounts?", '登录账号由谁来做？'],
    {
      self: ['User signs in', '用户自己登录', 'The human signs in.'],
      saved: [
        "Neo uses the user's saved passwords",
        'Neo 用用户保存的密码登录',
        'Use the saved password manager or browser autofill. Let that tool fill the credentials.',
      ],
    }
  ),
  verificationCodes: preference(
    ['Verification codes', '验证码'],
    ['Who should enter verification codes?', '验证码由谁来输入？'],
    {
      self: ['User enters them', '用户自己输入', 'The human handles the code.'],
      ask: [
        'Neo asks the user for the code in chat',
        'Neo 在聊天里问用户要验证码',
        "Request the human's code through report and wait before continuing.",
      ],
    }
  ),
  formFill: preference(
    ['Filling in forms', '填写表单'],
    ['May Neo fill in forms for the user?', 'Neo 可以替用户填表单吗？'],
    {
      ask: ['Neo asks the user first', 'Neo 先问用户', 'Ask before filling a form.'],
      fill: ['Neo fills them in', 'Neo 直接填写', 'Fill the form for the human.'],
    }
  ),
  payment: preference(['Payments', '付款'], ['Who should make payments?', '付款由谁来做？'], {
    self: ['User pays', '用户自己付款', 'The human handles the entire payment.'],
    fillStop: [
      'Neo fills it in, user presses Pay',
      'Neo 填好，用户点付款',
      'Prepare the form and leave the final button to the human.',
    ],
    confirmed: [
      'Neo pays after the user approves',
      '用户批准后 Neo 付款',
      'Request an action card for the final payment button.',
    ],
  }),
  commitments: preference(
    ['Sending, booking and canceling', '发送、预订和取消'],
    [
      'How should Neo send, book, cancel or accept terms for the user?',
      'Neo 替用户发送、预订、取消或接受条款时怎么做？',
    ],
    {
      ask: [
        'Neo asks the user first',
        'Neo 先问用户',
        'Request an action card before sending, booking, cancelling or accepting terms.',
      ],
      direct: [
        'Neo gets it ready, user approves',
        'Neo 准备好，用户来批准',
        'Prepare those actions and request an action card for the final step.',
      ],
    }
  ),
  humanStep: preference(
    ['When Neo needs the user', '需要用户动手时'],
    ['Where can the user step in when Neo needs them?', '需要用户动手时，用户用什么设备？'],
    {
      computer: [
        'User can use a computer',
        '可以用电脑',
        'The human can complete the step on a computer.',
      ],
      phoneOnly: [
        'Phone only',
        '只用手机',
        'Request a phone handoff and never ask the human to open a computer.',
      ],
    }
  ),
};

const preferences = Object.fromEntries(
  Object.entries(definitions).map(([key, { declaration }]) => [key, declaration])
);

export const DELEGATION_PACK_BRIEF: NeoPackBrief = {
  id: 'delegation',
  describe: 'Shared human preferences for delegated account, form and transaction work.',
  guidance: NEO_PACK_DELEGATION_INSTRUCTIONS,
  alwaysEnabled: true,
};

const briefing = (superpipe({})('delegation.briefing') as PipelineAPI)
  .input(['facts', 'desktop'])
  .pipe(
    (facts: Record<string, { value: unknown; configured: boolean }>, desktop: boolean) =>
      `${desktop ? NEO_PACK_DELEGATION_INSTRUCTIONS : NEO_PACK_DELEGATION_WORKER}\n\nDelegation preferences (data):\n${JSON.stringify(facts)}`,
    ['facts', 'desktop'],
    'text'
  )
  .end('text') as (
  facts: Record<string, { value: unknown; configured: boolean }>,
  desktop: boolean
) => string;

const desktopDelegationGuide = [
  'These preferences belong to the human. Use the displayed value even when it is an unconfigured default. Use report for any required human step or approval and wait for the answer.',
  '',
  ...Object.entries(definitions).map(([key, { desktopGuide }]) => `- ${key} ${desktopGuide}`),
].join('\n');

export function createDelegationPack(database: () => Database): NeoPack {
  const facts = () =>
    Object.fromEntries(
      Object.entries(preferences).map(([key, declaration]) => {
        const saved = getNeoPackPreference(
          database(),
          'delegation',
          { kind: 'global', key: '' },
          key
        );
        return [key, { value: saved?.value ?? declaration.default, configured: saved !== null }];
      })
    );
  const context = () => briefing(facts(), true);
  return {
    ...DELEGATION_PACK_BRIEF,
    preferences,
    instructions: context,
    workerContext: (todo) =>
      briefing(facts(), Boolean(todo.desktopApps?.length && todo.named?.desktopControl !== false)),
    workerTemplateContext: (template) =>
      template === DESKTOP_WORKER_TEMPLATE_KEY
        ? `${desktopDelegationGuide}\n\nDelegation preferences (data):\n${JSON.stringify(facts())}`
        : null,
  };
}
