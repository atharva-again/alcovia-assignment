import { loadFixture } from './fixtures.ts';

type FaqResult = {
  faq_id: string;
  question: string;
  answer: string;
  updated_at: string;
};

type Faq = FaqResult & { audience: string };

// Key by normalized canonical question so a newer FAQ ID keeps the same aliases.
// Use complete phrases to distinguish related topics, such as switching a mentor and moving a session.
const aliases = new Map(Object.entries({
  'what is the alcovia programme': ['what is alcovia', 'what is the alcovia program'],
  'how long is a mentor session': [
    'mentor session duration', 'mentor session length', 'how many minutes is a mentor session',
    'how long does a mentor session last', 'how long are coach check-ins',
  ],
  'what happens if a student misses a session': [
    'what if i miss my session', 'missed session policy', 'what if my child misses a session',
    'what happens if i skip a session',
  ],
  'how do i contact my coach': ['how can i reach my coach', 'how can i message my coach', 'how can i contact my coach'],
  'how often do parents get a progress report': [
    'when do parents get progress reports', 'how often are progress reports sent',
    'when will i get my child’s progress report',
  ],
  'where can i download the app': ['how do i download the app', 'where is the app download link', 'how do i get the app'],
  'when are workshops held': ['when are the workshops', 'what time are the workshops'],
  'can i change my mentor': ['how do i change my mentor', 'can i switch mentors', 'is it possible to switch mentors'],
  'can the programme be paused': ['can i pause the program', 'can i pause the programme', 'can i take a break for exams'],
  'what is a roadmap': ['what is my roadmap', 'what does a roadmap include'],
  'how is progress tracked': ['how do coaches track progress', 'how is my progress tracked'],
  'what payment methods are accepted': [
    'can i pay by upi', 'what are the payment options', 'can i pay in installments',
    'can i pay in instalments', 'can i pay by credit card',
  ],
  'is there a sibling discount': ['do you offer a sibling discount', 'discount for siblings', 'how much off for a second child'],
  'is there a winter break': ['when is winter break', 'what are the winter break dates', 'are there sessions during winter break'],
  'how do i reschedule a session': [
    'reschedule a session', 'what is the rescheduling policy', 'how much notice do i need to reschedule',
    'how many times can i reschedule a session', 'how do i move my mentor session',
    'how often can i reschedule my sessions', 'how much notice do i need to move a session',
  ],
  'what is the refund policy': [
    'refund policy', 'what is your refund policy', 'can i get a refund',
    'can i get my money back', 'will i get a full refund',
  ],
  'how is student data protected': ['who can see student data', 'how do you protect student data'],
  'what are the support hours on whatsapp': ['what are whatsapp support hours', 'when is whatsapp support available', 'when does whatsapp support open'],
  'do students get a certificate': ['will i get a certificate', 'is there a certificate on completion'],
  'does alcovia help with university applications': ['do you help with university applications', 'does alcovia help with college applications', 'do you write college applications'],
}));

function normalize(text: string): string {
  return text.toLowerCase().replace(/\p{P}+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function indexPublicFaqs(faqs: readonly Faq[]): ReadonlyMap<string, Faq> {
  const latest = new Map<string, Faq>();
  for (const faq of faqs) {
    if (faq.audience !== 'all') continue;
    const key = normalize(faq.question);
    const current = latest.get(key);
    // Fixture update dates are YYYY-MM-DD, so lexical order is date order.
    if (!current || faq.updated_at > current.updated_at) latest.set(key, faq);
  }

  const index = new Map(latest);
  for (const [topic, faq] of latest) {
    for (const phrase of aliases.get(topic) ?? []) {
      const key = normalize(phrase);
      const existing = index.get(key);
      if (existing && existing.faq_id !== faq.faq_id) {
        throw new Error(`Conflicting FAQ alias: ${phrase}`);
      }
      index.set(key, faq);
    }
  }
  return index;
}

const index = indexPublicFaqs(loadFixture<Faq[]>('faqs'));

export function searchFaqs(query: string): FaqResult[] {
  const faq = index.get(normalize(query));
  if (!faq) return [];
  const { faq_id, question, answer, updated_at } = faq;
  return [{ faq_id, question, answer, updated_at }];
}
