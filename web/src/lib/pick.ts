// Opens the system file picker. Must be called synchronously from a tap/click handler.
// The input element lives on <body> so the result still arrives if the screen changes.

let current: HTMLInputElement | null = null;

export function pickFiles(accept: string, multiple = true): Promise<File[]> {
  current?.remove();
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.multiple = multiple;
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.style.opacity = '0';
  document.body.appendChild(input);
  current = input;
  return new Promise((resolve) => {
    const finish = (files: File[]) => {
      input.remove();
      if (current === input) current = null;
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])), { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    input.click();
  });
}

export const ACCEPT = {
  any: 'video/*,audio/*,image/*,.mov,.mp4,.m4a,.mp3,.wav,.flac,.aac,.heic,.heif',
  visual: 'video/*,image/*,.mov,.mp4,.heic,.heif',
  audioish: 'audio/*,video/*,.m4a,.mp3,.wav,.flac,.aac,.mov,.mp4',
  video: 'video/*,.mov,.mp4,.m4v',
  image: 'image/*,.heic,.heif,.png,.jpg,.jpeg',
};
