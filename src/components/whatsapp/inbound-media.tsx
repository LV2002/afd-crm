"use client";

import { Download, FileText, ImageIcon } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/ui/button";

import { VoiceNote } from "./voice-note";
import { getWhatsAppMediaUrl } from "./media-actions";

/**
 * A picture, video or document somebody sent us.
 *
 * The bytes live in a private bucket, so they can only be shown through a
 * short-lived signed URL fetched on demand — the same rule every other
 * file in this system follows, and the reason this is not simply an
 * `<img src>`.
 *
 * Images load themselves as soon as the thread renders, because a photo
 * a student sent is the message. Anything else waits for a click: a
 * counsellor scrolling a year of conversation should not pull down four
 * videos to get past them.
 */
export function InboundMedia({
  messageId,
  mimeType,
  filename,
  outbound = false,
}: {
  messageId: string;
  mimeType: string | null;
  filename: string | null;
  outbound?: boolean;
}) {
  const [url, setUrl] = React.useState<string | null>(null);
  const [state, setState] = React.useState<"idle" | "loading" | "failed">("idle");
  const [problem, setProblem] = React.useState<string | null>(null);
  const isImage = (mimeType ?? "").startsWith("image/");
  const isAudio = (mimeType ?? "").startsWith("audio/");
  const isVideo = (mimeType ?? "").startsWith("video/");

  const load = React.useCallback(async () => {
    setState("loading");
    const result = await getWhatsAppMediaUrl(messageId);
    if (result.url) {
      setUrl(result.url);
      setState("idle");
    } else {
      setProblem(result.error ?? null);
      setState("failed");
    }
  }, [messageId]);

  // A voice note is small and is the message, so it is ready to play like a
  // photo is ready to see. A video waits for a click, as before.
  React.useEffect(() => {
    if (isImage || isAudio) void load();
  }, [isImage, isAudio, load]);

  if (isAudio) {
    return url ? (
      <VoiceNote src={url} outbound={outbound} />
    ) : (
      <span className="text-sm opacity-80">
        {state === "failed" ? (problem ?? "Could not load the voice note.") : "Loading the voice note…"}
      </span>
    );
  }

  if (isVideo) {
    return url ? (
      <video controls preload="metadata" src={url} className="max-h-72 w-auto max-w-full rounded-md" />
    ) : (
      <Button size="sm" variant="secondary" onClick={load} disabled={state === "loading"}>
        <Download className="size-4" />
        {state === "loading" ? "Getting the video…" : state === "failed" ? "Try again" : "Play video"}
      </Button>
    );
  }

  if (isImage) {
    if (url) {
      return (
        <a href={url} target="_blank" rel="noopener noreferrer">
          {/* A signed URL from a private bucket, valid for five minutes.
              next/image would cache it and then re-fetch it after it had
              expired, which is a broken image rather than an optimised one. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            alt={filename ?? "Image received on WhatsApp"}
            className="max-h-72 w-auto max-w-full rounded-md"
          />
        </a>
      );
    }
    return (
      <span className="flex items-center gap-2 text-sm opacity-80">
        <ImageIcon className="size-4" />
        {state === "failed" ? (problem ?? "Could not load the image.") : "Loading the image…"}
      </span>
    );
  }

  // A document: a card with the file's own name, like WhatsApp's.
  return (
    <span className="flex min-w-52 items-center gap-3 rounded-md bg-black/5 p-2.5 dark:bg-white/5">
      <FileText className="size-8 shrink-0 text-[#667781] dark:text-[#8696a0]" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{filename ?? "Document"}</span>
        <span className="text-xs opacity-70">{(mimeType ?? "file").split("/").pop()?.toUpperCase()}</span>
      </span>
      {url ? (
        <Button asChild size="sm" variant="secondary">
          <a href={url} target="_blank" rel="noopener noreferrer">
            <Download className="size-4" /> Open
          </a>
        </Button>
      ) : (
        <Button size="sm" variant="secondary" onClick={load} disabled={state === "loading"}>
          <Download className="size-4" />
          {state === "loading" ? "Getting it…" : state === "failed" ? "Try again" : "Open"}
        </Button>
      )}
    </span>
  );
}
