'use client';

import { Dialog } from '@base-ui/react/dialog';
import { Headphones, X } from 'lucide-react';

interface GenerateAudioPromptModalProps {
  isOpen: boolean;
  bookTitle?: string;
  onConfirm: () => void;
  onDismiss: () => void;
}

export function GenerateAudioPromptModal({
  isOpen,
  bookTitle,
  onConfirm,
  onDismiss,
}: GenerateAudioPromptModalProps) {
  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => !open && onDismiss()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100%-2rem)] max-w-md rounded-2xl border border-white/10 bg-[#1a1410]/95 backdrop-blur-xl text-white shadow-2xl z-50">
          <div className="p-6">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center shrink-0">
                  <Headphones className="w-5 h-5 text-amber-400" />
                </div>
                <div>
                  <Dialog.Title className="text-base font-semibold text-white">
                    Generate Audio?
                  </Dialog.Title>
                  {bookTitle && (
                    <p className="text-xs text-white/50 truncate max-w-[240px] mt-0.5">
                      {bookTitle}
                    </p>
                  )}
                </div>
              </div>
              <Dialog.Close
                onClick={onDismiss}
                className="rounded-lg p-1.5 text-white/50 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </Dialog.Close>
            </div>

            <Dialog.Description className="text-sm text-white/75 leading-relaxed mb-6">
              No audio has been generated for this book yet. Would you like to generate audio?
              Generation runs in the background so you can continue reading while chapters are
              converted.
            </Dialog.Description>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onDismiss}
                className="h-10 px-4 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-white/80 text-sm font-medium transition-colors"
              >
                Not now
              </button>
              <button
                type="button"
                onClick={onConfirm}
                className="h-10 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-sm font-semibold transition-colors"
              >
                Yes, select chapters
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
