// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const t = (en, ru, zh) => ({ label: en, translations: { ru, 'zh-CN': zh } });

export default defineConfig({
  site: 'https://diw-forge.pages.dev',
  integrations: [
    starlight({
      title: 'DIW Forge',
      description: 'Design, simulate and export direct-ink-written lattice scaffolds.',
      logo: { src: './src/assets/logo.svg' },
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        ru: { label: 'Русский', lang: 'ru' },
        zh: { label: '简体中文', lang: 'zh-CN' },
      },
      customCss: [
        '@fontsource/ibm-plex-sans/400.css',
        '@fontsource/ibm-plex-sans/500.css',
        '@fontsource/ibm-plex-sans/600.css',
        '@fontsource/ibm-plex-mono/400.css',
        '@fontsource/ibm-plex-mono/500.css',
        '@fontsource/ibm-plex-serif/400-italic.css',
        './src/styles/custom.css',
      ],
      sidebar: [
        {
          ...t('Getting started', 'Начало работы', '快速入门'),
          items: [
            { slug: 'start/interface' },
            { slug: 'start/first-scaffold' },
            { slug: 'start/paper-workflow' },
          ],
        },
        {
          ...t('Tabs', 'Вкладки', '选项卡'),
          items: [{ autogenerate: { directory: 'tabs' } }],
        },
      ],
      lastUpdated: false,
      pagination: true,
    }),
  ],
});
