// Dashboard part of the reference team portal extension.
// Demonstrates custom theme CSS variables, navigation overrides, a custom page route, and onboarding steps.
import {Card, Empty, Facts, useApp, type ExtensionWeb} from '../../../web/sdk';

function PortalPage() {
  const { state } = useApp();
  const count = state.extensions?.['example-team-portal']?.announcements ?? 0;
  return (
    <Card title="Team Portal" subtitle="Reference workspace portal page provided by an opt-in extension.">
      <Facts
        items={[
          ['Announcements', count],
          ['Timezone', state.runtime?.timezone || '—'],
          ['Active spaces', state.spaces.length],
        ]}
      />
      {count === 0 && (
        <Empty title="No announcements yet">
          Send <code>/portal Welcome team</code> in chat to store an announcement in the plugin table.
        </Empty>
      )}
    </Card>
  );
}

export default {
  theme: {
    cssVars: {
      '--accent': '#2563eb',
    },
    tagline: 'Team Workspace Portal',
  },
  navOverrides: {
    rename: {
      overview: 'Home',
    },
  },
  pages: [
    {
      id: 'portal',
      label: 'Portal',
      component: PortalPage,
      order: 50,
    },
  ],
  onboardingSteps: [
    {
      id: 'portal-first-announcement',
      title: 'Publish your first portal announcement',
      description: 'Use the /portal command in chat to post a workspace welcome message.',
      done: (state) => Number(state.extensions?.['example-team-portal']?.announcements || 0) > 0,
      actionLabel: 'Open Portal',
      actionPath: 'portal',
    },
  ],
} satisfies ExtensionWeb;
