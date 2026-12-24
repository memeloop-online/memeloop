import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ChatMessage } from 'memeloop';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Import from the source entry so vitest resolves through tsconfig paths.
import { AskQuestionContent, MemeLoopRuntimeProvider } from '../chat/index';

const mockAdapter = {
  conversationId: 'conv-1',
  messages: [],
  isRunning: false,
  isLoading: false,
  error: null,
  sendMessage: vi.fn(),
  cancel: vi.fn(),
  deleteTurn: vi.fn(),
  retryTurn: vi.fn(),
  resolveAskQuestion: vi.fn(),
  updateMessage: vi.fn(),
  onError: vi.fn(),
};

function makeMessage(data: Record<string, unknown>): ChatMessage {
  return {
    messageId: 'msg-1',
    turnId: 'turn-1',
    conversationId: 'conv-1',
    originNodeId: 'test',
    originSequence: 1,
    timestamp: Date.now(),
    lamportClock: Date.now(),
    role: 'tool',
    content: `Result from ask-question: ${JSON.stringify(data)}`,
    parts: [{
      type: 'tool-result',
      toolName: 'ask-question',
      result: JSON.stringify(data),
      payload: data,
    }],
  };
}

function renderWithProvider(children: React.ReactNode) {
  return render(
    <MemeLoopRuntimeProvider adapter={mockAdapter}>{children}</MemeLoopRuntimeProvider>,
  );
}

describe('AskQuestionContent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('single-select (default)', () => {
    it('renders question text and options', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Which workspace?',
        options: [{ label: 'Wiki A' }, { label: 'Wiki B' }],
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.getByText('Which workspace?')).toBeInTheDocument();
      expect(screen.getByText('Wiki A')).toBeInTheDocument();
      expect(screen.getByText('Wiki B')).toBeInTheDocument();
    });

    it('calls resolveAskQuestion with option label when clicked', async () => {
      const message = makeMessage({
        type: 'ask-question',
        questionId: 'q-1',
        question: 'Pick one',
        options: [{ label: 'Option 1' }],
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      fireEvent.click(screen.getByText('Option 1'));
      expect(mockAdapter.resolveAskQuestion).toHaveBeenCalledWith('q-1', 'Option 1');
      expect(await screen.findByText('Answered')).toBeVisible();
    });

    it('locks pending submissions and persists only after acceptance', async () => {
      let accept!: () => void;
      mockAdapter.resolveAskQuestion.mockReturnValueOnce(
        new Promise<void>(resolve => {
          accept = resolve;
        }),
      );
      const message = makeMessage({
        type: 'ask-question',
        questionId: 'q-1',
        question: 'Pick one',
        options: [{ label: 'A' }],
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      const option = screen.getByRole('button', { name: 'A' });
      fireEvent.click(option);
      expect(option).toBeDisabled();
      fireEvent.click(option);
      expect(mockAdapter.resolveAskQuestion).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Answered')).toBeNull();
      expect(mockAdapter.updateMessage).not.toHaveBeenCalled();
      await act(async () => {
        accept();
      });
      expect(screen.getByText('Answered')).toBeVisible();
      expect(option).toBeDisabled();
      expect(mockAdapter.updateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ askQuestionAnswered: true }),
        }),
      );
    });

    it('shows freeform input when allowFreeform is true', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Pick or type',
        options: [{ label: 'X' }],
        allowFreeform: true,
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.getByPlaceholderText('Your answer...')).toBeInTheDocument();
    });

    it('does not show freeform input when allowFreeform is false', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Only options',
        options: [{ label: 'X' }],
        allowFreeform: false,
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.queryByPlaceholderText('Your answer...')).not.toBeInTheDocument();
    });
  });

  describe('multi-select', () => {
    it('renders checkboxes for options', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Select tags',
        inputType: 'multi-select',
        options: [{ label: 'journal' }, { label: 'important' }],
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.getByText('journal')).toBeInTheDocument();
      expect(screen.getByText('important')).toBeInTheDocument();
      expect(screen.getByText('Confirm selection')).toBeInTheDocument();
    });

    it('submits comma-separated values when confirmed', async () => {
      const message = makeMessage({
        type: 'ask-question',
        questionId: 'q-2',
        question: 'Select tags',
        inputType: 'multi-select',
        options: [{ label: 'journal' }, { label: 'important' }, { label: 'todo' }],
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      const checkboxes = screen.getAllByRole('checkbox');
      fireEvent.click(checkboxes[0]);
      fireEvent.click(checkboxes[2]);
      fireEvent.click(screen.getByText('Confirm selection'));
      expect(mockAdapter.resolveAskQuestion).toHaveBeenCalledWith('q-2', 'journal, todo');
      expect(await screen.findByText('journal, todo')).toBeVisible();
    });
  });

  describe('text input', () => {
    it('shows only text input with no options', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Describe changes',
        inputType: 'text',
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.getByPlaceholderText('Your answer...')).toBeInTheDocument();
      expect(screen.queryByText('Confirm selection')).not.toBeInTheDocument();
    });

    it('retains the draft after failure and retries without prematurely marking the answer', async () => {
      const failure = new Error('Could not send');
      mockAdapter.resolveAskQuestion.mockRejectedValueOnce(failure);
      const message = makeMessage({
        type: 'ask-question',
        questionId: 'q-3',
        question: 'Describe changes',
        inputType: 'text',
      });
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      fireEvent.change(screen.getByPlaceholderText('Your answer...'), {
        target: { value: 'my answer' },
      });
      fireEvent.click(screen.getByText('Submit'));
      expect(mockAdapter.resolveAskQuestion).toHaveBeenCalledWith('q-3', 'my answer');
      await waitFor(() => {
        expect(mockAdapter.onError).toHaveBeenCalledWith(failure, 'resolve-question');
      });
      expect(screen.getByPlaceholderText('Your answer...')).toHaveValue('my answer');
      expect(mockAdapter.updateMessage).not.toHaveBeenCalled();
      expect(screen.queryByText('Answered')).toBeNull();
      fireEvent.click(screen.getByText('Submit'));
      expect(await screen.findByText('Answered')).toBeVisible();
      expect(mockAdapter.resolveAskQuestion).toHaveBeenCalledTimes(2);
      expect(mockAdapter.updateMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('answered state persistence', () => {
    it('recognizes a durable answer after reopening even when the following model request failed', () => {
      const message = makeMessage({ type: 'ask-question', questionId: 'old', question: 'Which?', options: [{ label: 'A' }] });
      const answer = {
        conversationId: message.conversationId,
        timestamp: message.timestamp + 1,
        originNodeId: 'test',
        originSequence: 2,
        lamportClock: 2,
        role: 'user' as const,
        messageId: 'reply',
        turnId: 'ask-question:old:turn',
        content: 'A',
      };
      render(
        <MemeLoopRuntimeProvider adapter={{ ...mockAdapter, messages: [answer] }}>
          <AskQuestionContent message={message} />
        </MemeLoopRuntimeProvider>,
      );
      expect(screen.getByText('Answered')).toBeVisible();
      expect(screen.getByRole('button', { name: 'A' })).toBeDisabled();
    });

    it('keeps accepted answers read-only if the subsequent metadata update fails', async () => {
      const failure = new Error('Could not persist metadata');
      mockAdapter.updateMessage.mockRejectedValueOnce(failure);
      const message = makeMessage({ type: 'ask-question', questionId: 'q', question: 'Pick one', options: [{ label: 'A' }] });
      renderWithProvider(<AskQuestionContent message={message} />);
      fireEvent.click(screen.getByRole('button', { name: 'A' }));
      await waitFor(() => {
        expect(mockAdapter.onError).toHaveBeenCalledWith(failure, 'update-message');
      });
      expect(screen.getByText('Answered')).toBeVisible();
      expect(screen.getByRole('button', { name: 'A' })).toBeDisabled();
    });

    it('initializes answered=true from metadata', () => {
      const message = makeMessage({
        type: 'ask-question',
        question: 'Already answered',
        options: [{ label: 'A' }],
      });
      message.metadata = { askQuestionAnswered: true };
      renderWithProvider(<AskQuestionContent message={message} agentId='agent-1' />);
      expect(screen.getByText('Answered')).toBeInTheDocument();
    });
  });

  describe('fallback', () => {
    it('returns null when JSON is unparseable', () => {
      const message: ChatMessage = makeMessage({});
      message.content = 'not json content';
      const { container } = renderWithProvider(
        <AskQuestionContent message={message} agentId='agent-1' />,
      );
      expect(container.firstChild).toBeNull();
    });
  });
});
