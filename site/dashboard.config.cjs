module.exports = {
    content: ['../dashboard/index.html', '../dashboard/**/*.jsx'],
    theme: {
    extend: {
      fontFamily: {
      sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      colors: {
      ink: {
        950: '#08090b',
        925: '#0b0d10',
        900: '#0f1115',
        875: '#13161b',
        850: '#171a20',
        800: '#1e2229',
        750: '#262b34',
        700: '#2f343f',
        650: '#3a4150',
        600: '#a8b2c5',
        500: '#b1baca',
        400: '#bcc6d8',
        300: '#a8aebc',
        200: '#c6cbd6',
        100: '#e2e5ec',
        50: '#f3f5f9',
      },
      // store accents — distinct but muted enough to coexist
      canonical: { DEFAULT: '#e8b54a', soft: '#3a2e16', line: '#5c4720' },
      artifact: { DEFAULT: '#5ec2e6', soft: '#11313d', line: '#1d4d61' },
      index: { DEFAULT: '#b08cf5', soft: '#241a3e', line: '#3a2c63' },
      ledger: { DEFAULT: '#7fcf9f', soft: '#143025', line: '#234d3b' },
      // states
      warn: { DEFAULT: '#f0a043', soft: '#3a2912', line: '#5c401d' },
      danger: { DEFAULT: '#ef6c6c', soft: '#3a1717', line: '#5c2424' },
      ok: { DEFAULT: '#6dc790', soft: '#15301f', line: '#244c36' },
      },
      boxShadow: {
      'inset-hair': 'inset 0 0 0 1px rgba(255,255,255,0.04)',
      },
    },
    },
  };
