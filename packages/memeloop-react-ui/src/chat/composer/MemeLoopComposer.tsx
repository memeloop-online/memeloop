import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CloseIcon from '@mui/icons-material/Close';
import LibraryBooksIcon from '@mui/icons-material/LibraryBooks';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import SendIcon from '@mui/icons-material/Send';
import StopCircleIcon from '@mui/icons-material/StopCircle';
import { Box, Button, Chip, IconButton, Paper, styled, Tooltip } from '@mui/material';
import React, { useEffect, useId, useRef, useState } from 'react';

import { useMemeLoopChatContext } from '../runtime/MemeLoopChatContext.js';
import type { MemeLoopComposerLabels, MemeLoopComposerProps } from '../types.js';
import { useConversationMentions } from '../useConversationMentions.js';

const defaultLabels: MemeLoopComposerLabels = {
  input: 'Message',
  continueConversation: 'Continue generating',
  send: 'Send message',
  cancel: 'Stop generating',
  addFile: 'Add file',
  removeFile: fileName => `Remove ${fileName}`,
  removeTiddler: (workspaceName, tiddlerTitle) => `Remove ${workspaceName}: ${tiddlerTitle}`,
};

const Root = styled(Paper)`
  display: flex;
  flex-direction: column;
  padding: 12px 16px;
  gap: 8px;
  border-radius: 0;
`;

const Row = styled(Box)`
  display: flex;
  align-items: center;
  gap: 12px;

  @container memeloop-chat (max-width: 480px) {
    gap: 4px;
    flex-wrap: wrap;
  }
`;

const InputContainer = styled(Box)`
  flex: 1;
  min-width: 0;
  .assistant-ui-composer-input {
    width: 100%;
    min-height: 40px;
    max-height: 150px;
    padding: 10px 14px;
    border-radius: 20px;
    border: 1px solid ${(props) => props.theme.palette.divider};
    background-color: ${(props) => props.theme.palette.background.paper};
    color: ${(props) => props.theme.palette.text.primary};
    font-family: inherit;
    font-size: 0.9375rem;
    line-height: 1.5;
    resize: none;
    outline: none;

    &:focus {
      border-color: ${(props) => props.theme.palette.primary.main};
    }
  }

  @container memeloop-chat (max-width: 480px) {
    .assistant-ui-composer-input {
      min-height: 36px;
      padding: 8px 10px;
      border-radius: 12px;
    }
  }
`;

export const MemeLoopComposer: React.FC<MemeLoopComposerProps> = ({
  onFileSelect,
  onWikiTiddlerSelect,
  selectedFile,
  selectedWikiTiddlers = [],
  onClearFile,
  onClearAttachments,
  onRemoveWikiTiddler,
  renderAttachmentActions,
  renderAttachmentPicker,
  renderComposerToolbar,
  labels: labelOverrides,
  placeholder = 'Type a message...',
  disabled = false,
}) => {
  const labels = { ...defaultLabels, ...labelOverrides };
  const { attachmentsRef, adapter, reportOperationError } = useMemeLoopChatContext();
  const aui = useAui();
  const fileInputReference = useRef<HTMLInputElement>(null);
  const isRunning = useAuiState(state => state.thread.isRunning);
  const draftText = useAuiState(state => state.composer.text);
  const appliedDraft = useRef<string | undefined>(undefined);
  useEffect(() => {
    const draft = adapter.composerDraft;
    if (!draft || draft.conversationId !== adapter.conversationId || appliedDraft.current === draft.requestId) return;
    appliedDraft.current = draft.requestId;
    aui.composer.setText([draftText, draft.text].filter(Boolean).join('\n\n'));
    draft.onApplied?.();
  }, [adapter.composerDraft, adapter.conversationId, aui, draftText]);
  const mentions = useConversationMentions(adapter.conversationId, adapter.conversationMentions, draftText);
  const mentionListId = useId();
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  useEffect(() => {
    setActiveMentionIndex(0);
  }, [mentions.results]);
  const canSubmit = useAuiState(state => state.thread.isRunning ? state.composer.canCancel : state.composer.canSend);

  const canContinue = !isRunning && !draftText.trim() && !selectedFile && !selectedWikiTiddlers.length &&
    adapter.canContinue === true && !!adapter.continueConversation;
  const actionLabel = isRunning ? labels.cancel : canContinue ? labels.continueConversation : labels.send;
  const continueTurn = () => {
    void adapter.continueConversation?.().catch((error: unknown) => {
      reportOperationError(error, 'continue-conversation');
    });
  };

  // Sync host-controlled attachments into the ref that onNew reads.
  useEffect(() => {
    attachmentsRef.current = {
      sendToMentionedConversations: async text => {
        if (mentions.selected.length > 0 && (selectedFile || selectedWikiTiddlers.length > 0)) {
          throw new Error('Remove attachments before delivering to a conversation inbox');
        }
        return mentions.send(text);
      },
      file: selectedFile,
      wikiTiddlers: selectedWikiTiddlers,
      restoreComposerDraft: text => {
        aui.composer.setText(text);
      },
      clearHostAttachments: onClearAttachments ?? (() => {
        onClearFile?.();
        for (let index = selectedWikiTiddlers.length - 1; index >= 0; index -= 1) {
          onRemoveWikiTiddler?.(index);
        }
      }),
    };
  }, [attachmentsRef, onClearAttachments, onClearFile, onRemoveWikiTiddler, selectedFile, selectedWikiTiddlers, mentions.send]);

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file && onFileSelect) {
      onFileSelect(file);
    }
    if (event.target) {
      event.target.value = '';
    }
  };

  return (
    <ComposerPrimitive.Root asChild>
      <form
        style={{ display: 'contents' }}
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <Root elevation={0}>
          {mentions.selected.length > 0 && (
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
              {mentions.selected.map(item => (
                <Chip
                  key={item.conversationId}
                  label={'@' + item.title}
                  onDelete={() => {
                    mentions.remove(item.conversationId);
                  }}
                  disabled={disabled}
                />
              ))}
            </Box>
          )}
          {mentions.open && (
            <Box id={mentionListId} role='listbox' aria-label='Conversations' sx={{ maxHeight: 180, overflowY: 'auto' }}>
              {mentions.results.map((item, index) => (
                <Button
                  role='option'
                  aria-selected={index === activeMentionIndex}
                  key={item.conversationId}
                  onMouseEnter={() => {
                    setActiveMentionIndex(index);
                  }}
                  onMouseDown={event => {
                    event.preventDefault();
                  }}
                  onClick={() => {
                    aui.composer.setText(mentions.select(item));
                  }}
                >
                  {item.title} <small>{item.conversationId}</small>
                </Button>
              ))}
              {mentions.error !== undefined && <Box role='alert'>Unable to search conversations</Box>}
            </Box>
          )}
          <InputContainer>
            <ComposerPrimitive.Input
              aria-label={labels.input}
              aria-controls={mentions.open ? mentionListId : undefined}
              aria-autocomplete={adapter.conversationMentions ? 'list' : undefined}
              disabled={disabled}
              placeholder={placeholder}
              className='assistant-ui-composer-input'
              data-testid='agent-message-input'
              onKeyDown={event => {
                if (mentions.open && mentions.results.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                  event.preventDefault();
                  setActiveMentionIndex(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + mentions.results.length) % mentions.results.length);
                  return;
                }
                if (mentions.open && event.key === 'Escape') {
                  event.preventDefault();
                  mentions.dismiss();
                  return;
                }
                if (mentions.open && mentions.results.length > 0 && (event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  aui.composer.setText(mentions.select(mentions.results[activeMentionIndex] ?? mentions.results[0]));
                  return;
                }
                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                if (canContinue && !disabled) {
                  event.preventDefault();
                  event.stopPropagation();
                  continueTurn();
                  return;
                }
                const composerState = aui.composer.getState();
                const threadState = aui.thread.getState();
                if (composerState.canSend && !threadState.isRunning) {
                  event.preventDefault();
                  event.stopPropagation();
                  aui.composer.send();
                }
              }}
            />
          </InputContainer>

          <Row>
            <Box sx={{ display: 'flex', gap: 0.5 }}>
              {(onFileSelect || renderAttachmentPicker) && (
                <>
                  {onFileSelect && (
                    <input
                      ref={fileInputReference}
                      type='file'
                      accept='image/*'
                      style={{ display: 'none' }}
                      aria-label={labels.addFile}
                      data-testid='agent-file-input'
                      onChange={handleFileChange}
                    />
                  )}
                  {renderAttachmentPicker
                    ? renderAttachmentPicker({
                      disabled,
                      getDraft: () => aui.composer.getState().text,
                      openFilePicker: () => fileInputReference.current?.click(),
                      selectWikiTiddler: tiddler => onWikiTiddlerSelect?.(tiddler),
                    })
                    : (
                      <Tooltip title={labels.addFile} disableInteractive>
                        <span>
                          <IconButton
                            size='small'
                            onClick={() => fileInputReference.current?.click()}
                            disabled={disabled}
                            data-testid='agent-attach-button'
                            aria-label={labels.addFile}
                          >
                            <AttachFileIcon data-testid='attach-icon' />
                          </IconButton>
                        </span>
                      </Tooltip>
                    )}
                </>
              )}
              {renderAttachmentActions}
            </Box>

            <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center' }}>
              {renderComposerToolbar}
            </Box>

            <Tooltip title={actionLabel} disableInteractive>
              <span>
                <IconButton
                  type='button'
                  size='small'
                  color='primary'
                  data-testid='agent-send-button'
                  aria-label={actionLabel}
                  disabled={(!canContinue && !canSubmit) || (disabled && !isRunning)}
                  onClick={() => {
                    if (isRunning) aui.composer.cancel();
                    else if (canContinue) continueTurn();
                    else aui.composer.send();
                  }}
                >
                  {isRunning ? <StopCircleIcon data-testid='cancel-icon' /> : canContinue ? <PlayArrowIcon /> : <SendIcon data-testid='send-icon' />}
                </IconButton>
              </span>
            </Tooltip>
          </Row>

          {(selectedFile || selectedWikiTiddlers.length > 0) && (
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
              {selectedFile && (
                <Chip
                  size='small'
                  label={selectedFile.name}
                  onDelete={onClearFile}
                  deleteIcon={<CloseIcon aria-label={labels.removeFile(selectedFile.name)} />}
                  aria-label={labels.removeFile(selectedFile.name)}
                  title={labels.removeFile(selectedFile.name)}
                  data-testid='attachment-preview'
                />
              )}
              {selectedWikiTiddlers.map((tiddler, index) => (
                <Chip
                  key={`${tiddler.workspaceName}-${tiddler.tiddlerTitle}-${index}`}
                  size='small'
                  icon={<LibraryBooksIcon />}
                  label={`${tiddler.workspaceName}: ${tiddler.tiddlerTitle}`}
                  onDelete={() => onRemoveWikiTiddler?.(index)}
                  aria-label={labels.removeTiddler(tiddler.workspaceName, tiddler.tiddlerTitle)}
                  title={labels.removeTiddler(tiddler.workspaceName, tiddler.tiddlerTitle)}
                  data-testid={`wiki-tiddler-chip-${index}`}
                />
              ))}
            </Box>
          )}
        </Root>
      </form>
    </ComposerPrimitive.Root>
  );
};
