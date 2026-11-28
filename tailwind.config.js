/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        base: {
          950: '#050810',
          900: '#070B14',
          850: '#0A101C',
          800: '#0C1322',
          750: '#101a2c',
          700: '#131f35',
        },
        edge: {
          DEFAULT: 'rgba(120, 160, 220, 0.14)',
          strong: 'rgba(120, 160, 220, 0.26)',
        },
        accent: {
          DEFAULT: '#3B82F6',
          soft: '#60A5FA',
          cyan: '#22D3EE',
        },
        ok: '#22C55E',
        warn: '#F59E0B',
        danger: '#EF4444',
        muted: '#7C8AA5',
      },
      fontFamily: {
        sans: [
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          '"PingFang SC"',
          '"Microsoft YaHei"',
          '"Noto Sans SC"',
          'sans-serif',
        ],
        mono: ['"JetBrains Mono"', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: {
        panel: '0 1px 0 0 rgba(255,255,255,0.03) inset, 0 18px 40px -24px rgba(0,0,0,0.9)',
        glow: '0 0 0 1px rgba(59,130,246,0.35), 0 0 28px -6px rgba(59,130,246,0.45)',
      },
      keyframes: {
        pulseSoft: {
          '0%,100%': { opacity: '1' },
          '50%': { opacity: '0.35' },
        },
        scan: {
          '0%': { transform: 'translateX(-100%)' },
          '100%': { transform: 'translateX(100%)' },
        },
      },
      animation: {
        pulseSoft: 'pulseSoft 1.8s ease-in-out infinite',
        scan: 'scan 2.4s linear infinite',
      },
    },
  },
  plugins: [],
}
