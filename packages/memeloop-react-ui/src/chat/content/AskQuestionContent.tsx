import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlineOutlined';
import QuestionMarkIcon from '@mui/icons-material/HelpOutlineOutlined';
import SendIcon from '@mui/icons-material/Send';
import { Box, Button, ButtonBase, Checkbox, FormGroup, Paper, styled, TextField, Tooltip, Typography } from '@mui/material';
import { validateAskQuestionPresentationPayload } from 'memeloop';
import type { AskQuestionPresentationPayload, ConversationMessageListProjection } from 'memeloop';
import { type ChatMessage, getChatMessageParts, isToolResultPart } from 'memeloop/conversation';
import React, { memo, useCallback, useState } from 'react';

import { useMemeLoopChatContext } from '../runtime/MemeLoopChatContext.js';

const QuestionContainer = styled(Paper)`
  box-sizing: border-box;
  width: 100%;
  padding: 12px;
  background: ${(props) => props.theme.palette.action.hover};
  border-radius: 8px;
  border-left: 3px solid ${(props) => props.theme.palette.info.main};
`;

const QuestionHeader = styled(Box)`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
`;

const OptionButton = styled(ButtonBase, {
  shouldForwardProp: (property) => property !== '$selected',
})<{ $selected?: boolean; disabled?: boolean }>`
  display: flex;
  align-items: flex-start;
  width: 100%;
  text-align: left;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid
    ${(props) => (props.$selected ? props.theme.palette.primary.main : props.theme.palette.divider)};
  background: ${(props) =>
  props.$selected
    ? props.theme.palette.primary.main + '14'
    : props.theme.palette.background.paper};
  transition:
    background 0.15s,
    border-color 0.15s;
  cursor: ${(props) => (props.disabled ? 'default' : 'pointer')};
  opacity: ${(props) => (props.disabled ? 0.6 : 1)};

  &:hover:not(:disabled) {
    background: ${(props) => props.$selected ? props.theme.palette.primary.main + '22' : props.theme.palette.action.hover};
    border-color: ${(props) => props.theme.palette.primary.main};
  }
`;

const OptionsStack = styled(Box)`
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
`;

const FreeformContainer = styled(Box)`
  display: flex;
  gap: 8px;
  margin-top: 12px;
  align-items: flex-end;
`;

type AskQuestionData = AskQuestionPresentationPayload;

type AskQuestionMessage = ChatMessage | ConversationMessageListProjection;

function isCanonicalChatMessage(message: AskQuestionMessage): message is ChatMessage {
  return Array.isArray(message.parts);
}

function parseAskQuestionData(message: AskQuestionMessage): AskQuestionData | null {
  if (isCanonicalChatMessage(message)) {
    const toolResult = getChatMessageParts(message).find(isToolResultPart);
    const payload = toolResult ? validateAskQuestionPresentationPayload(toolResult.payload) : undefined;
    if (payload) return payload;
    return null;
  }
  for (const presentation of message.presentations ?? []) {
    if (presentation.kind !== 'tool-result' || presentation.toolName !== 'ask-question' || presentation.truncated) continue;
    const payload = validateAskQuestionPresentationPayload(presentation.payload);
    if (payload) return payload;
  }
  return null;
}

const OptionWithTooltip: React.FC<{ description?: string; children: React.ReactElement }> = ({
  description,
  children,
}) => {
  if (!description) return children;
  return (
    <Tooltip title={description} placement='top' arrow enterDelay={300}>
      {children}
    </Tooltip>
  );
};

export interface AskQuestionContentProps {
  message: AskQuestionMessage;
  agentId?: string;
  labels?: Partial<AskQuestionContentLabels>;
}

export interface AskQuestionContentLabels {
  answerPlaceholder: string;
  submit: string;
  confirmSelection: string;
  answered: string;
}

const defaultLabels: AskQuestionContentLabels = {
  answerPlaceholder: 'Your answer...',
  submit: 'Submit',
  confirmSelection: 'Confirm selection',
  answered: 'Answered',
};

export const AskQuestionContent: React.FC<AskQuestionContentProps> = memo(
  ({ message, labels }) => {
    const data = parseAskQuestionData(message);
    if (!data) return null;
    return <QuestionForm key={JSON.stringify([message.conversationId, message.messageId, data.questionId])} message={message} data={data} labels={labels} />;
  },
);

function QuestionForm({ message, data, labels: labelOverrides }: AskQuestionContentProps & { data: AskQuestionData }) {
  const labels = { ...defaultLabels, ...labelOverrides };
  const { adapter, reportOperationError } = useMemeLoopChatContext();
  const [freeformText, setFreeformText] = useState('');
  const [checkedOptions, setCheckedOptions] = useState(new Set<string>());
  const [submitting, setSubmitting] = useState(false);
  const [submittedAnswer, setSubmittedAnswer] = useState<string>();
  const { questionId, inputType = 'single-select' } = data;
  // Hosts with immutable history persist the answer as a user turn. Its
  // existence, not the outcome of the subsequent model run, confirms receipt.
  const answerTurnId = questionId && `ask-question:${questionId}:turn`;
  const answered = message.metadata?.askQuestionAnswered === true || submittedAnswer !== undefined ||
    Boolean(answerTurnId && adapter.messages.some(row =>
      row.role === 'user' && row.conversationId === message.conversationId && row.turnId === answerTurnId
    ));
  const disabled = answered || submitting || !questionId || !adapter.resolveAskQuestion;

  const submitAnswer = async (answer: string) => {
    if (disabled || !answer || !questionId || !adapter.resolveAskQuestion) return;
    setSubmitting(true);
    try {
      await adapter.resolveAskQuestion(questionId, answer);
      setSubmittedAnswer(answer);
    } catch (error) {
      reportOperationError(error, 'resolve-question');
      return;
    } finally {
      setSubmitting(false);
    }
    // The answer was accepted. A metadata write failure must not enable a second submission.
    if (adapter.updateMessage && isCanonicalChatMessage(message)) {
      try {
        await adapter.updateMessage({
          ...message,
          metadata: { ...message.metadata, askQuestionAnswered: true },
        });
      } catch (error) {
        reportOperationError(error, 'update-message');
      }
    }
  };

  const handleToggleOption = useCallback((label: string) => {
    setCheckedOptions((previous) => {
      const next = new Set(previous);
      if (next.has(label)) {
        next.delete(label);
      } else {
        next.add(label);
      }
      return next;
    });
  }, []);

  const handleSubmit = () => {
    const text = freeformText.trim();
    void submitAnswer(inputType === 'multi-select' ? [...checkedOptions, ...(text ? [text] : [])].join(', ') : text);
  };

  return (
    <QuestionContainer elevation={0} data-testid='ask-question-container' aria-busy={submitting}>
      <QuestionHeader>
        <QuestionMarkIcon color='info' fontSize='small' />
        <Typography variant='subtitle2'>{data.question}</Typography>
      </QuestionHeader>

      {data.options && data.options.length > 0 && inputType !== 'text' && (
        <OptionsStack>
          {data.options.map((option, index) => (
            <OptionWithTooltip key={option.label} description={option.description}>
              {inputType === 'single-select'
                ? (
                  <OptionButton
                    data-testid={answered ? undefined : `ask-question-option-${index}`}
                    disabled={disabled}
                    $selected={submittedAnswer === option.label}
                    onClick={() => {
                      void submitAnswer(option.label);
                    }}
                  >
                    <Typography variant='body2'>{option.label}</Typography>
                  </OptionButton>
                )
                : (
                  <OptionButton
                    data-testid={answered ? undefined : `ask-question-option-${index}`}
                    disabled={disabled}
                    onClick={() => {
                      handleToggleOption(option.label);
                    }}
                  >
                    <FormGroup>
                      <Checkbox
                        disabled={disabled}
                        checked={checkedOptions.has(option.label)}
                        onClick={(event) => {
                          event.stopPropagation();
                        }}
                        onChange={() => {
                          handleToggleOption(option.label);
                        }}
                      />
                      <Typography variant='body2'>{option.label}</Typography>
                    </FormGroup>
                  </OptionButton>
                )}
            </OptionWithTooltip>
          ))}
        </OptionsStack>
      )}

      {(data.allowFreeform || inputType === 'text') && (
        <FreeformContainer>
          <TextField
            data-testid={answered ? undefined : 'ask-question-text-input'}
            fullWidth
            multiline
            maxRows={4}
            size='small'
            disabled={disabled}
            value={freeformText}
            onChange={(event) => {
              setFreeformText(event.target.value);
            }}
            placeholder={labels.answerPlaceholder}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                handleSubmit();
              }
            }}
          />
          <Button
            data-testid={answered ? undefined : 'ask-question-submit'}
            variant='contained'
            size='small'
            disabled={disabled || !freeformText.trim()}
            onClick={handleSubmit}
            endIcon={<SendIcon />}
          >
            {labels.submit}
          </Button>
        </FreeformContainer>
      )}

      {inputType === 'multi-select' && data.options && data.options.length > 0 && (
        <Box sx={{ mt: 1 }}>
          <Button
            data-testid={answered ? undefined : 'ask-question-multiselect-submit'}
            size='small'
            disabled={disabled || checkedOptions.size === 0}
            onClick={handleSubmit}
            endIcon={<CheckCircleOutlineIcon />}
          >
            {labels.confirmSelection}
          </Button>
        </Box>
      )}

      {answered && (
        <Box sx={{ mt: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
          <CheckCircleOutlineIcon color='success' fontSize='small' />
          <Typography variant='caption' color='success.main' role='status'>
            {labels.answered}
          </Typography>
          {submittedAnswer && <Typography variant='body2'>{submittedAnswer}</Typography>}
        </Box>
      )}
    </QuestionContainer>
  );
}

AskQuestionContent.displayName = 'AskQuestionContent';
