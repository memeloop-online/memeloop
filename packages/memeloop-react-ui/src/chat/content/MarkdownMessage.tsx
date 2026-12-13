import { Box } from '@mui/material';
import Markdown from 'markdown-to-jsx/react';
import React, { memo, useContext, useMemo } from 'react';
import { MessageLinkContext, type MessageLinks } from './messageLinks.js';

const markdownOptions = {
  disableParsingRawHTML: true,
  forceWrapper: true,
  overrides: { img: ({ alt }: { alt?: string }) => <>{alt}</> },
};
const streamingOptions = { ...markdownOptions, optimizeForStreaming: true };

export const MarkdownMessage = memo(function MarkdownMessage({ text, streaming, links: linkOverride }: { text: string; streaming: boolean; links?: MessageLinks }) {
  const contextLinks = useContext(MessageLinkContext);
  const links = linkOverride ?? contextLinks;
  const options = useMemo(() => {
    const base = streaming ? streamingOptions : markdownOptions;
    if (!links) return base;
    return {
      ...base,
      overrides: {
        ...base.overrides,
        a: ({ href, children }: React.ComponentProps<'a'>) => {
          const destination = href && links.resolve(href);
          return (
            <a
              href={destination}
              title={destination}
              onClick={event => {
                event.preventDefault();
                if (destination) links.open(destination);
              }}
              onAuxClick={event => {
                if (event.button !== 1) return;
                event.preventDefault();
                if (destination) links.open(destination);
              }}
            >
              {children}
            </a>
          );
        },
      },
    };
  }, [links, streaming]);
  return (
    <Box
      data-testid='markdown-message'
      sx={{
        minWidth: 0,
        overflowX: 'auto',
        overflowWrap: 'anywhere',
        '& p, & ul, & ol, & blockquote, & pre': { my: 1 },
        '& p:first-of-type': { mt: 0 },
        '& p:last-child': { mb: 0 },
        '& table': { width: '100%', borderCollapse: 'collapse', my: 1, overflowWrap: 'normal' },
        '& th, & td': { border: 1, borderColor: 'divider', px: 1.25, py: 0.75, textAlign: 'start' },
        '& th': { bgcolor: 'action.hover' },
        '& pre': { overflowX: 'auto', bgcolor: 'action.hover', p: 1, borderRadius: 1 },
        '& blockquote': { borderInlineStart: 2, borderColor: 'divider', mx: 0, paddingInlineStart: 1.5 },
        '& a': { color: 'inherit', textDecoration: 'underline' },
      }}
    >
      <Markdown options={options}>{text}</Markdown>
    </Box>
  );
});
