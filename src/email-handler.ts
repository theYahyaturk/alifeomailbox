import PostalMime from 'postal-mime';
import type { ForwardableEmailMessage, ExecutionContext } from '@cloudflare/workers-types';
import type { Env } from './types';

export async function handleIncomingEmail(
  message: ForwardableEmailMessage,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> {
  const emailId = crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    console.log(`[Email Handler] New incoming email from "${message.from}" to "${message.to}"`);

    // 1. Read raw RFC822 email buffer
    const rawBuffer = await new Response(message.raw).arrayBuffer();

    // 2. Backup raw .eml in Cloudflare R2 (optional if R2 is configured)
    let rawEmlKey: string | null = null;
    if (env.ATTACHMENTS_BUCKET) {
      try {
        rawEmlKey = `raw/${emailId}.eml`;
        await env.ATTACHMENTS_BUCKET.put(rawEmlKey, rawBuffer, {
          httpMetadata: { contentType: 'message/rfc822' },
          customMetadata: {
            from: message.from,
            to: message.to,
            timestamp: now
          }
        });
      } catch (r2Err) {
        console.warn(`[R2 Warning] Could not save raw EML:`, r2Err);
        rawEmlKey = null;
      }
    }

    // 3. Parse MIME with postal-mime
    const parser = new PostalMime();
    const parsed = await parser.parse(rawBuffer);

    // Clean sender and recipient emails (strip brackets, trim, lowercase)
    let senderEmail = (parsed.from?.address || message.from || '').trim().toLowerCase().replace(/^[<"']+|[>"']+$/g, '');
    const senderName = parsed.from?.name || null;
    let recipientEmail = (message.to || (parsed.to && parsed.to[0]?.address) || 'yahya@alifeo.com').trim().toLowerCase().replace(/^[<"']+|[>"']+$/g, '');

    const cc = parsed.cc ? parsed.cc.map(c => c.address).filter(Boolean).join(', ') : null;
    const bcc = parsed.bcc ? parsed.bcc.map(b => b.address).filter(Boolean).join(', ') : null;
    const replyTo = parsed.replyTo ? parsed.replyTo.map(r => r.address).filter(Boolean).join(', ') : null;

    const subject = parsed.subject || '(No Subject)';
    const textBody = parsed.text || '';
    const htmlBody = parsed.html || (textBody ? `<pre style="font-family: inherit; white-space: pre-wrap;">${escapeHtml(textBody)}</pre>` : '');
    
    // Snippet preview (first ~160 chars)
    const rawSnippet = extractTextFromHtml(textBody || htmlBody).replace(/\s+/g, ' ').trim();
    const snippet = rawSnippet.slice(0, 160);

    const hasAttachments = parsed.attachments && parsed.attachments.length > 0 ? 1 : 0;
    const threadId = parsed.messageId || emailId;

    // 4. Ensure recipient alias exists for user filtering
    const matchingUser = await env.DB.prepare('SELECT id FROM users WHERE email = ? LIMIT 1').bind(recipientEmail).first<{ id: string }>();
    const targetUser = matchingUser || await env.DB.prepare('SELECT id FROM users WHERE role = "admin" LIMIT 1').first<{ id: string }>();
    if (targetUser) {
      const aliasExists = await env.DB.prepare('SELECT id FROM aliases WHERE address = ?').bind(recipientEmail).first();
      if (!aliasExists) {
        const aliasId = `alias_${crypto.randomUUID().slice(0, 8)}`;
        const localPart = recipientEmail.split('@')[0];
        const displayName = localPart.charAt(0).toUpperCase() + localPart.slice(1);
        await env.DB.prepare(`
          INSERT INTO aliases (id, user_id, address, display_name, is_default, created_at)
          VALUES (?, ?, ?, ?, 0, ?)
        `).bind(aliasId, targetUser.id, recipientEmail, displayName, now).run();
      }
    }

    // 5. FIRST Save email into D1 emails table (parent record MUST exist for foreign keys!)
    await env.DB.prepare(`
      INSERT INTO emails (
        id, message_id, thread_id, direction, folder,
        sender, sender_name, recipient, cc, bcc, reply_to,
        subject, snippet, text_body, html_body, raw_eml_key,
        is_read, is_starred, has_attachments, created_at
      ) VALUES (?, ?, ?, 'inbound', 'inbox', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `).bind(
      emailId,
      parsed.messageId || null,
      threadId,
      senderEmail,
      senderName,
      recipientEmail,
      cc,
      bcc,
      replyTo,
      subject,
      snippet,
      textBody,
      htmlBody,
      rawEmlKey,
      hasAttachments,
      now
    ).run();

    console.log(`[Email Handler] Successfully saved email ${emailId} for ${recipientEmail} (from: ${senderEmail}) into Inbox!`);

    // 6. THEN Process attachments (now foreign key email_id is guaranteed to exist!)
    if (parsed.attachments && parsed.attachments.length > 0) {
      for (const att of parsed.attachments) {
        try {
          const attachmentId = crypto.randomUUID();
          const safeFilename = (att.filename || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
          const r2Key = `attachments/${emailId}/${attachmentId}_${safeFilename}`;
          const contentType = att.mimeType || 'application/octet-stream';
          let size = 0;
          let base64Content: string | null = null;

          if (typeof att.content === 'string') {
            size = new TextEncoder().encode(att.content).length;
            base64Content = btoa(att.content);
          } else if (att.content instanceof Uint8Array) {
            size = att.content.byteLength;
            let binary = '';
            const bytes = att.content;
            const len = bytes.byteLength;
            for (let i = 0; i < len; i++) {
              binary += String.fromCharCode(bytes[i]);
            }
            base64Content = btoa(binary);
          } else if (att.content && 'byteLength' in att.content) {
            const bytes = new Uint8Array(att.content as ArrayBuffer);
            size = bytes.byteLength;
            let binary = '';
            const len = bytes.byteLength;
            for (let i = 0; i < len; i++) {
              binary += String.fromCharCode(bytes[i]);
            }
            base64Content = btoa(binary);
          }

          if (env.ATTACHMENTS_BUCKET) {
            try {
              await env.ATTACHMENTS_BUCKET.put(r2Key, att.content, {
                httpMetadata: { contentType }
              });
            } catch (r2AttErr) {
              console.warn(`[R2 Warning] Could not save attachment ${safeFilename}:`, r2AttErr);
            }
          }

          await env.DB.prepare(`
            INSERT INTO attachments (id, email_id, filename, content_type, size, r2_key, content_id, data, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            attachmentId,
            emailId,
            att.filename || 'attachment',
            contentType,
            size,
            r2Key,
            att.contentId || null,
            base64Content,
            now
          ).run();

          console.log(`[Email Handler] Saved attachment ${safeFilename} (${size} bytes) for email ${emailId}`);
        } catch (attErr) {
          console.error(`[Email Handler Attachment Error] Failed to save attachment:`, attErr);
        }
      }
    }

  } catch (error: any) {
    console.error(`[Email Handler Error for ID ${emailId}]:`, error);
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function extractTextFromHtml(html: string): string {
  const decoded = html
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex, decimal) => {
      const codePoint = hex ? parseInt(hex, 16) : parseInt(decimal, 10);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : ' ';
    });

  return decoded
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .trim();
}
