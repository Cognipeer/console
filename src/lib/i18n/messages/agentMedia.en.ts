/** Build › Media: the agent's image tools (`AgentMediaPanel.tsx`, `mediaCapabilities.ts`). Under `agents.media`. */
export const agentMediaEn = {
  title: 'Media',
  description: 'Pictures: the models the agent calls as tools to make, change and read them.',
  badgeOn: 'On · {on} of {total}',
  loading: 'Loading models…',
  loadFailed: 'The models could not be loaded. What is saved stays as it is.',
  groups: {
    image: 'Image',
  },
  model: {
    label: {
      image: 'Image model',
      llm: 'Vision model',
    },
    placeholder: 'Pick a model',
    required: 'Pick a model. The agent cannot be saved without one.',
    hint: 'Only the models in Model Hub’s {category} category are listed.',
    hintNeeds: 'Only the models in Model Hub’s {category} category that can do this are listed.',
    hintVision: 'Language models in Model Hub that accept images are listed.',
    empty: 'No {category} model in this project. Add one in Model Hub, then pick it here.',
    emptyLink: 'Model Hub',
    unavailable: 'The picked model cannot do this any more.',
  },
  categories: {
    image: 'Image',
    llm: 'Language model',
  },
  requirements: {
    bucket: 'needs a bucket',
    uploads: 'needs file uploads',
    met: 'met',
    notMet: 'not met',
  },
  warnings: {
    bucket: {
      title: 'Results are not saved',
      text: 'This agent has no bucket, so what this makes cannot be saved or shown in the chat. The agent can still be saved: when asked, it tells the person why, without calling the model.',
      link: 'Pick a bucket',
    },
    uploads: {
      title: 'Nothing reaches this',
      text: 'People cannot attach files to this agent, so there is nothing to read. Turn on “Let people attach files”.',
      link: 'Files settings',
    },
  },
  sizeNote: 'Result files larger than {mb} MB are not saved. This limit is separate from Files › Largest file.',
  describeNotNeeded: 'Every model this agent answers with sees pictures itself, so this is not needed. It is used only with a model that cannot see images.',
  modelCannot: 'The picked model cannot do this.',
  pickModelFirst: 'Pick a model that can do this first.',
  filesNoBucket: {
    title: 'Media results are not saved',
    text: 'The agent can still be saved. Without a bucket, the pictures Media makes cannot be saved or shown in the chat; the agent tells the person why.',
  },
  kinds: {
    image: {
      generate: {
        title: 'Generate',
        description: 'The agent can create pictures from a description. They are saved to the agent’s files and delivered with the answer.',
      },
      edit: {
        title: 'Edit',
        description: 'The agent can change an attached or created picture from a description, such as removing the background.',
        settings: {
          mask: { label: 'Let the agent mark the area to change', description: 'Sends a mask with the picture, so only that part is redrawn.' },
        },
      },
      describe: {
        title: 'Describe',
        description: 'The agent can read pictures even when the model that answers cannot see images: a model that can see describes them for it.',
      },
    },
  },
};
