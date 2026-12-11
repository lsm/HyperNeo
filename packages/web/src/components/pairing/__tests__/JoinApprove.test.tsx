import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinApprovePage } from '../JoinApprovePage.tsx';
import { JoinRequestsCard } from '../JoinRequestsCard.tsx';

const NOW = 1_800_000_000_000;
const waiting = (requestId: string, secondsLeft = 75) => ({
  requestId,
  browser: 'Firefox on Linux',
  address: '100.64.0.7',
  expiresAt: NOW + secondsLeft * 1000,
});

type Reply = { status: number; body: unknown };

function serve(pending: Reply | Reply[], approve: Reply = { status: 200, body: { ok: true } }) {
  const pendingReplies = Array.isArray(pending) ? [...pending] : [pending];
  const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
    const reply =
      path === '/join/pending'
        ? (pendingReplies.length > 1 ? pendingReplies.shift() : pendingReplies[0])!
        : approve;
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function openApproveLink(requestId: string) {
  history.replaceState(null, '', '/join/approve');
  location.hash = `#${requestId}`;
}

const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

const approveCalls = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls
    .filter(([path]) => path === '/join/approve')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('JoinApprovePage', () => {
  it('approves the linked request with the typed match code', async () => {
    openApproveLink('req-linked');
    const fetchMock = serve({
      status: 200,
      body: { now: NOW, requests: [waiting('req-other'), waiting('req-linked')] },
    });
    const page = render(<JoinApprovePage />);

    await wait();

    page.getByText('Firefox on Linux');
    expect(page.getByText('100.64.0.7')).toBeTruthy();
    expect(page.getByText('1:15 left')).toBeTruthy();
    await wait(5000);
    expect(page.getByText('1:10 left')).toBeTruthy();

    const approve = page.getByRole('button', {
      name: 'Approve',
    }) as HTMLButtonElement;
    fireEvent.input(page.getByLabelText('Code shown on the new browser'), {
      target: { value: 'kq' },
    });
    expect(approve.disabled).toBe(true);
    fireEvent.input(page.getByLabelText('Code shown on the new browser'), {
      target: { value: 'kqxm' },
    });
    fireEvent.click(approve);

    await wait();

    page.getByText(
      'Approved. A new browser signs in on its own. On a new phone, tap Open before its time runs out.'
    );
    expect(approveCalls(fetchMock)).toEqual([{ requestId: 'req-linked', code: 'KQXM' }]);
  });

  it('says a wrong code denied the request', async () => {
    openApproveLink('req-linked');
    serve(
      { status: 200, body: { now: NOW, requests: [waiting('req-linked')] } },
      { status: 403, body: { error: 'denied' } }
    );
    const page = render(<JoinApprovePage />);
    await wait();
    fireEvent.input(page.getByLabelText('Code shown on the new browser'), {
      target: { value: 'ABCD' },
    });
    fireEvent.click(page.getByRole('button', { name: 'Approve' }));
    await wait();
    page.getByText('Wrong code, so the request was denied. The new browser can ask again.');
  });

  it('tells an unpaired phone to use a paired browser or the terminal', async () => {
    openApproveLink('req-linked');
    serve({ status: 403, body: { error: 'not_allowed' } });
    const page = render(<JoinApprovePage />);
    await wait();
    page.getByText(
      `This device is not paired on ${location.host}. Approve from the card on a paired browser, or run hyperneo devices approve on the daemon's machine.`
    );
    expect(page.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('says when the linked request is no longer waiting', async () => {
    openApproveLink('req-gone');
    serve({ status: 200, body: { now: NOW, requests: [waiting('req-other')] } });
    const page = render(<JoinApprovePage />);
    await wait();
    page.getByText('This request is no longer waiting. Ask the new browser to request again.');
  });

  it('counts time left on the daemon clock when the browser clock is off', async () => {
    openApproveLink('req-linked');
    const daemonNow = NOW - 10 * 60_000;
    serve({
      status: 200,
      body: {
        now: daemonNow,
        requests: [{ ...waiting('req-linked'), expiresAt: daemonNow + 75_000 }],
      },
    });
    const page = render(<JoinApprovePage />);
    await wait();
    page.getByText('1:15 left');
    expect(page.getByRole('button', { name: 'Approve' })).toBeTruthy();
  });

  it('keeps the code entry after a failed approval so it can be tried again', async () => {
    openApproveLink('req-linked');
    const fetchMock = serve(
      { status: 200, body: { now: NOW, requests: [waiting('req-linked')] } },
      { status: 503, body: {} }
    );
    const page = render(<JoinApprovePage />);
    await wait();
    fireEvent.input(page.getByLabelText('Code shown on the new browser'), {
      target: { value: 'ABCD' },
    });
    fireEvent.click(page.getByRole('button', { name: 'Approve' }));
    await wait();
    page.getByText('Could not approve. Check the connection and try again.');
    fireEvent.click(page.getByRole('button', { name: 'Approve' }));
    await wait();
    expect(approveCalls(fetchMock)).toEqual([
      { requestId: 'req-linked', code: 'ABCD' },
      { requestId: 'req-linked', code: 'ABCD' },
    ]);
  });

  it('says when this address cannot reach the join routes instead of calling the device unpaired', async () => {
    openApproveLink('req-linked');
    serve({ status: 403, body: { error: 'transport_refused' } });
    const page = render(<JoinApprovePage />);
    await wait();
    page.getByText(
      `HyperNeo refuses join approvals on ${location.host}. Open it on its HTTPS address or on the daemon's machine.`
    );
    expect(page.queryByText(/is not paired/)).toBeNull();
  });
});

describe('JoinRequestsCard', () => {
  it('lists every waiting request with its own code entry and closes when none are left', async () => {
    const fetchMock = serve([
      {
        status: 200,
        body: { now: NOW, requests: [waiting('req-a'), waiting('req-b', 30)] },
      },
      { status: 200, body: { now: NOW, requests: [] } },
    ]);
    const card = render(<JoinRequestsCard />);

    await wait();

    card.getByText('Browsers asking to join');
    expect(card.getAllByLabelText('Code shown on the new browser')).toHaveLength(2);
    expect(card.getByText('0:30 left')).toBeTruthy();

    fireEvent.input(card.getAllByLabelText('Code shown on the new browser')[1], {
      target: { value: 'WXYZ' },
    });
    fireEvent.click(card.getAllByRole('button', { name: 'Approve' })[1]);
    await wait();
    card.getByText(
      'Approved. A new browser signs in on its own. On a new phone, tap Open before its time runs out.'
    );
    expect(approveCalls(fetchMock)).toEqual([{ requestId: 'req-b', code: 'WXYZ' }]);

    await wait(5000);
    expect(card.queryByText('Browsers asking to join')).toBeNull();
  });

  it('shows nothing when no request is waiting', async () => {
    const fetchMock = serve({ status: 200, body: { now: NOW, requests: [] } });
    const card = render(<JoinRequestsCard />);
    await wait();
    expect(fetchMock).toHaveBeenCalledWith('/join/pending', expect.anything());
    expect(card.container.textContent).toBe('');
  });
});
