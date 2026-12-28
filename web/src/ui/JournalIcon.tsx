// Lightweight marks for the phone journal. The surrounding controls supply the labels.
const lines = {
  pen: 'M4 20l1.2-5.1L17.6 2.5a1.7 1.7 0 0 1 2.4 0L21.5 4a1.7 1.7 0 0 1 0 2.4L9.1 18.8 4 20ZM14.6 5.5l3.9 3.9M5.2 14.9l3.9 3.9M2.5 22h13',
  arrow: 'M2 12h20m-7-6 7 6-7 6',
  send: 'M3 4l18 8-18 8 3-8-3-8Zm3 8h8',
  done: 'M4 12.5l5 5L20 6',
  photo: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Zm-2 12 5-5 5 5 3-3 5 5M16 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z',
  camera: 'M4 7h3l2-3h6l2 3h3q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2Zm12 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  attach: 'M20 11 11 20a5.3 5.3 0 0 1-7.5-7.5l9-9A3.6 3.6 0 1 1 18 9l-9 9a2 2 0 0 1-3-3l8-8',
  book: 'M12 6C8 4 5 4 2 4v15q5-1 10 1 5-2 10-1V4q-5 0-10 2Zm0 0v14',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0',
}
export function JournalIcon({ name, size = 20 }: { name: keyof typeof lines, size?: number }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
    strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round"><path d={lines[name]} /></svg>
}

export function InkLine() {
  return <svg aria-hidden="true" width="120" height="9" viewBox="0 0 120 9" fill="currentColor">
    <path d="M1 6Q33 1 71 2T119 4Q72 2 33 6L8 8l3-1-10 1 7-2Z" />
    <path opacity=".45" d="M9 5Q46 1 75 1L38 3 19 6Z" />
  </svg>
}
