// DuoPlan Telegram Serverless schema.
// Important: Telegram Serverless does not enforce foreign keys. All relationships
// below are plain columns; cascades/orphan protection must be implemented in lib/.

import {
  table,
  integer,
  text,
  real,
  index,
  uniqueIndex,
  unique,
  primaryKey,
  blob,
} from 'sdk/db';

// -----------------------------------------------------------------------------
// Metadata and access control
// -----------------------------------------------------------------------------

export const appMeta = table('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const closedCodes = table('closed_codes', {
  code: text('code').primaryKey(),
  closedAt: integer('closed_at').notNull(),
});

export const rateLimits = table('rate_limits', {
  bucketKey: text('bucket_key').primaryKey(),
  count: integer('count').notNull(),
  expiresAt: integer('expires_at').notNull().default(0),
});

export const users = table('users', {
  tgId: integer('tg_id').primaryKey(),
  username: text('username'),
  displayName: text('display_name').notNull().default(''),
  role: text('role').notNull().default('a'),
  pairId: integer('pair_id'),
  points: integer('points').notNull().default(0),
  streak: integer('streak').notNull().default(0),
  lastActivity: text('last_activity'),
  bestStreak: integer('best_streak').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  timezone: text('timezone').notNull().default('Europe/Moscow'),
  gender: text('gender'),
  digestTime: text('digest_time'),
  digestEnabled: integer('digest_enabled').notNull().default(1),
  datesDigestTime: text('dates_digest_time'),
  datesDigestEnabled: integer('dates_digest_enabled').notNull().default(1),
  accentColor: text('accent_color'),
  photoUrl: text('photo_url'),
  showAvatar: integer('show_avatar').notNull().default(1),
  partnerCustomName: text('partner_custom_name'),
  customName: text('custom_name'),
  weeklyDigestEnabled: integer('weekly_digest_enabled').notNull().default(0),
  weeklyDigestTime: text('weekly_digest_time'),
  weeklyDigestDay: text('weekly_digest_day').notNull().default('sun'),
  showCycleCalendar: integer('show_cycle_calendar'),
});

export const pairs = table('pairs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  name1: text('name1').notNull(),
  name2: text('name2').notNull().default(''),
  userA: integer('user_a').notNull(),
  userB: integer('user_b').notNull().default(0),
  startedAt: text('started_at').notNull(),
  togetherPts: integer('together_pts').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  timezone: text('timezone').notNull().default('Europe/Moscow'),
  awaitingReturn: integer('awaiting_return').notNull().default(0),
  lastPartner: integer('last_partner').notNull().default(0),
  placePickId: integer('place_pick_id'),
  moviePickId: integer('movie_pick_id'),
});

export const pairMembers = table('pair_members', {
  tgId: integer('tg_id').primaryKey(),
  pairId: integer('pair_id').notNull(),
  role: text('role').notNull().default('a'),
  joinedAt: integer('joined_at').notNull(),
}, (t) => ({
  pairIdx: index('idx_pair_members_pair').on(t.pairId),
  pairRoleUidx: uniqueIndex('idx_pair_members_role').on(t.pairId, t.role),
}));

export const memberStats = table('member_stats', {
  pairId: integer('pair_id').notNull(),
  tgId: integer('tg_id').notNull(),
  points: integer('points').notNull().default(0),
  streak: integer('streak').notNull().default(0),
  bestStreak: integer('best_streak').notNull().default(0),
  lastActivity: text('last_activity'),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.pairId, t.tgId] }),
}));

// -----------------------------------------------------------------------------
// Planning, dates and daily progress
// -----------------------------------------------------------------------------

export const tasks = table('tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  title: text('title').notNull(),
  status: text('status').notNull().default('open'),
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
  completedBy: integer('completed_by'),
  completedAt: integer('completed_at'),
  day: text('day'),
  time: text('time'),
  isPrivate: integer('is_private').notNull().default(0),
  monthly: integer('monthly').notNull().default(0),
  yearly: integer('yearly').notNull().default(0),
}, (t) => ({
  pairIdx: index('idx_tasks_pair').on(t.pairId, t.status),
}));

export const dates = table('dates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  title: text('title').notNull(),
  day: text('day').notNull(),
  recurs: integer('recurs').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  time: text('time'),
  isPrivate: integer('is_private').notNull().default(0),
  createdBy: integer('created_by').notNull().default(0),
  monthly: integer('monthly').notNull().default(0),
  kind: text('kind').notNull().default('date'),
  showYears: integer('show_years').notNull().default(0),
}, (t) => ({
  pairIdx: index('idx_dates_pair').on(t.pairId, t.day),
}));

export const dailyRolls = table('daily_rolls', {
  pairId: integer('pair_id').notNull(),
  day: text('day').notNull(),
  dailyValue: text('daily_value').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.pairId, t.day] }),
}));

export const dailyCompletions = table('daily_completions', {
  pairId: integer('pair_id').notNull(),
  tgId: integer('tg_id').notNull(),
  day: text('day').notNull(),
  completedAt: integer('completed_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.pairId, t.tgId, t.day] }),
  pairDayIdx: index('idx_daily_completions_pair_day').on(t.pairId, t.day),
}));

// -----------------------------------------------------------------------------
// Diary and personal content
// -----------------------------------------------------------------------------

export const memories = table('memories', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  authorId: integer('author_id').notNull(),
  body: text('body').notNull(),
  day: text('day').notNull(),
  createdAt: integer('created_at').notNull(),
  title: text('title'),
  photoId: integer('photo_id'),
}, (t) => ({
  pairIdx: index('idx_memories_pair').on(t.pairId, t.createdAt),
}));

// Original binary photos. Bytes are stored as BLOB, never base64 in the DB.
export const photos = table('photos', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  ownerId: integer('owner_id').notNull(),
  entityType: text('entity_type').notNull().default('memory'),
  entityId: integer('entity_id').notNull(),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  data: blob('data').notNull(),
  operationId: text('operation_id'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  entityIdx: index('idx_photos_entity').on(t.entityType, t.entityId),
  pairIdx: index('idx_photos_pair').on(t.pairId),
  operationIdx: uniqueIndex('idx_photos_operation').on(t.pairId, t.operationId),
}));

export const photoDataChunks = table('photo_data_chunks', {
  photoId: integer('photo_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  size: integer('size').notNull(),
  data: blob('data').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.photoId, t.chunkIndex] }),
}));

// Temporary chunks for resumable photo upload. Chunks are raw original
// bytes and are deleted together with the upload after a successful save.
export const photoUploads = table('photo_uploads', {
  id: text('id').primaryKey(),
  ownerId: integer('owner_id').notNull(),
  pairId: integer('pair_id').notNull(),
  entityType: text('entity_type').notNull().default('memory'),
  entityId: integer('entity_id').notNull(),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  chunkSize: integer('chunk_size').notNull(),
  totalChunks: integer('total_chunks').notNull(),
  sha256: text('sha256'),
  operationId: text('operation_id'),
  status: text('status').notNull().default('pending'),
  resultPhotoId: integer('result_photo_id'),
  resultJson: text('result_json'),
  startedAt: integer('started_at'),
  completedAt: integer('completed_at'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => ({
  expiresIdx: index('idx_photo_uploads_expires').on(t.expiresAt),
}));

export const photoUploadChunks = table('photo_upload_chunks', {
  uploadId: text('upload_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  size: integer('size').notNull(),
  data: blob('data').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.uploadId, t.chunkIndex] }),
}));

export const notes = table('notes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  title: text('title').notNull(),
  body: text('body'),
  comment: text('comment'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  url: text('url'),
}, (t) => ({
  tgIdx: index('idx_notes_tg').on(t.tgId, t.updatedAt),
}));

export const quotes = table('quotes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  authorId: integer('author_id').notNull(),
  body: text('body').notNull(),
  source: text('source'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  pairIdx: index('idx_quotes_pair').on(t.pairId, t.createdAt),
}));

// -----------------------------------------------------------------------------
// Wishes, places, trips, goals and savings
// -----------------------------------------------------------------------------

export const wishes = table('wishes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  ownerId: integer('owner_id').notNull(),
  body: text('body').notNull(),
  done: integer('done').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  doneAt: integer('done_at'),
  url: text('url'),
  comment: text('comment'),
  isPrivate: integer('is_private').notNull().default(0),
  sharedAt: integer('shared_at'),
  photoId: integer('photo_id'),
}, (t) => ({
  pairIdx: index('idx_wishes_pair').on(t.pairId, t.done),
}));

export const places = table('places', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  title: text('title').notNull(),
  note: text('note'),
  url: text('url'),
  visited: integer('visited').notNull().default(0),
  visitedAt: integer('visited_at'),
  visitedBy: integer('visited_by'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  pairIdx: index('idx_places_pair').on(t.pairId, t.visited),
}));

export const trips = table('trips', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  title: text('title').notNull(),
  note: text('note'),
  visited: integer('visited').notNull().default(0),
  visitedAt: integer('visited_at'),
  visitedBy: integer('visited_by'),
  createdAt: integer('created_at').notNull(),
  savingId: integer('saving_id'),
}, (t) => ({
  pairIdx: index('idx_trips_pair').on(t.pairId, t.visited),
  // Intended by migration 0052; absent from the inspected production DB.
  savingIdx: index('idx_trips_saving').on(t.savingId),
}));

export const goals = table('goals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  title: text('title').notNull(),
  isPrivate: integer('is_private').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  pairIdx: index('idx_goals_pair').on(t.pairId, t.isPrivate),
}));

export const goalItems = table('goal_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  goalId: integer('goal_id').notNull(),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  title: text('title').notNull(),
  done: integer('done').notNull().default(0),
  doneAt: integer('done_at'),
  doneBy: integer('done_by'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  goalIdx: index('idx_goal_items_goal').on(t.goalId, t.done),
}));

export const savings = table('savings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  kind: text('kind').notNull().default('personal'),
  title: text('title').notNull(),
  target: integer('target').notNull(),
  collected: integer('collected').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  pairIdx: index('idx_savings_pair').on(t.pairId, t.kind),
}));

export const savingsDeposits = table('savings_deposits', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  savingId: integer('saving_id').notNull(),
  tgId: integer('tg_id').notNull(),
  amount: integer('amount').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  savingIdx: index('idx_savings_deposits_saving').on(t.savingId, t.createdAt),
}));

// -----------------------------------------------------------------------------
// Movies, ratings and collections
// -----------------------------------------------------------------------------

export const movies = table('movies', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  createdBy: integer('created_by').notNull(),
  imdbId: text('imdb_id').notNull(),
  title: text('title').notNull(),
  year: integer('year'),
  kind: text('kind').notNull().default('movie'),
  rating: real('rating'),
  genres: text('genres'),
  runtime: integer('runtime'),
  seasons: integer('seasons'),
  episodes: integer('episodes'),
  url: text('url'),
  watched: integer('watched').notNull().default(0),
  watchedAt: integer('watched_at'),
  watchedBy: integer('watched_by'),
  createdAt: integer('created_at').notNull(),
  ratingSource: text('rating_source'),
  ratingCheckedAt: integer('rating_checked_at'),
  details: text('details'),
  resumePosition: text('resume_position'),
}, (t) => ({
  idPairUidx: uniqueIndex('idx_movies_id_pair').on(t.id, t.pairId),
  pairIdx: index('idx_movies_pair').on(t.pairId, t.watched),
  pairImdbUidx: uniqueIndex('idx_movies_pair_imdb').on(t.pairId, t.imdbId),
}));

export const movieGroups = table('movie_groups', {
  id: text('id').primaryKey(),
  pairId: integer('pair_id').notNull(),
  title: text('title').notNull(),
  groupType: text('group_type').notNull().default('collection'),
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  idPairUnique: unique('uq_movie_groups_id_pair').on(t.id, t.pairId),
}));

export const movieGroupItems = table('movie_group_items', {
  pairId: integer('pair_id').notNull(),
  groupId: text('group_id').notNull(),
  movieId: integer('movie_id').notNull(),
  position: integer('position').notNull().default(0),
  addedBy: integer('added_by').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.groupId, t.movieId] }),
  movieUnique: unique('uq_movie_group_items_movie').on(t.movieId),
  orderIdx: index('idx_movie_group_items_order').on(t.pairId, t.groupId, t.position, t.movieId),
}));

export const movieRatings = table('movie_ratings', {
  movieId: integer('movie_id').notNull(),
  tgId: integer('tg_id').notNull(),
  rating: integer('rating').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.movieId, t.tgId] }),
  movieIdx: index('idx_movie_ratings_movie').on(t.movieId),
}));

// -----------------------------------------------------------------------------
// Health and Flo data
// -----------------------------------------------------------------------------

export const cycleProfiles = table('cycle_profiles', {
  tgId: integer('tg_id').primaryKey(),
  avgCycleLength: integer('avg_cycle_length').notNull().default(28),
  avgPeriodLength: integer('avg_period_length').notNull().default(5),
  cycleLengthKnown: integer('cycle_length_known').notNull().default(0),
  shareEnabled: integer('share_enabled').notNull().default(0),
  shareLevel: text('share_level').notNull().default('phases'),
  onboarded: integer('onboarded').notNull().default(0),
  notifyEnabled: integer('notify_enabled').notNull().default(0),
  notifyPeriod: integer('notify_period').notNull().default(1),
  notifyOvulation: integer('notify_ovulation').notNull().default(1),
  notifyFertile: integer('notify_fertile').notNull().default(1),
  notifyDelay: integer('notify_delay').notNull().default(1),
  notifyPeriodDays: integer('notify_period_days').notNull().default(2),
  notifyDelayDays: integer('notify_delay_days').notNull().default(3),
  notifyDiary: integer('notify_diary').notNull().default(0),
  shareNotify: integer('share_notify').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  shareSex: integer('share_sex').notNull().default(0),
  shareMood: integer('share_mood').notNull().default(0),
  shareSleep: integer('share_sleep').notNull().default(0),
  shareBbt: integer('share_bbt').notNull().default(0),
  shareConfirmed: integer('share_confirmed').notNull().default(0),
  context: text('context'),
});

export const cyclePeriods = table('cycle_periods', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date'),
  endUnknown: integer('end_unknown').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  tgStartUnique: unique('uq_cycle_periods_tg_start').on(t.tgId, t.startDate),
  tgStartIdx: index('idx_cycle_periods_tg_start').on(t.tgId, t.startDate),
}));

export const cycleLogs = table('cycle_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  date: text('date').notNull(),
  flow: text('flow'),
  clots: integer('clots').notNull().default(0),
  energy: text('energy'),
  mood: text('mood'),
  symptoms: text('symptoms'),
  symptomsClear: integer('symptoms_clear').notNull().default(0),
  note: text('note'),
  sex: text('sex'),
  leakage: text('leakage'),
  painScore: integer('pain_score'),
  painLocations: text('pain_locations'),
  lifeImpact: text('life_impact'),
  mucus: text('mucus'),
  sleepHours: real('sleep_hours'),
  sleepQuality: text('sleep_quality'),
  stress: text('stress'),
  sick: integer('sick').notNull().default(0),
  travel: integer('travel').notNull().default(0),
  weightKg: real('weight_kg'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  sexCount: integer('sex_count').notNull().default(1),
  bleedingDetails: text('bleeding_details'),
}, (t) => ({
  tgDateUnique: unique('uq_cycle_logs_tg_date').on(t.tgId, t.date),
  tgDateIdx: index('idx_cycle_logs_tg_date').on(t.tgId, t.date),
}));

export const cycleMeasurements = table('cycle_measurements', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  date: text('date').notNull(),
  time: text('time'),
  kind: text('kind').notNull(),
  value: real('value'),
  unit: text('unit'),
  result: text('result'),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  tgDateIdx: index('idx_cycle_measurements_tg_date').on(t.tgId, t.date),
}));

export const cycleMeds = table('cycle_meds', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  name: text('name').notNull(),
  category: text('category'),
  dosage: text('dosage'),
  form: text('form'),
  schedule: text('schedule'),
  startDate: text('start_date').notNull(),
  endDate: text('end_date'),
  status: text('status').notNull().default('active'),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  tgIdx: index('idx_cycle_meds_tg').on(t.tgId, t.status),
}));

export const cycleMedLogs = table('cycle_med_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  medId: integer('med_id').notNull(),
  tgId: integer('tg_id').notNull(),
  date: text('date').notNull(),
  time: text('time'),
  status: text('status').notNull(),
  doseTaken: text('dose_taken'),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  medDateUnique: unique('uq_cycle_med_logs_med_date').on(t.medId, t.date),
  tgDateIdx: index('idx_cycle_med_logs_tg_date').on(t.tgId, t.date),
}));

export const healthMeds = table('health_meds', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  name: text('name').notNull(),
  dosage: text('dosage'),
  form: text('form'),
  schedule: text('schedule'),
  remindEnabled: integer('remind_enabled').notNull().default(0),
  remindTime: text('remind_time'),
  startDate: text('start_date').notNull(),
  endDate: text('end_date'),
  status: text('status').notNull().default('active'),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  tgIdx: index('idx_health_meds_tg').on(t.tgId, t.status),
}));

export const healthMedLogs = table('health_med_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  medId: integer('med_id').notNull(),
  tgId: integer('tg_id').notNull(),
  date: text('date').notNull(),
  time: text('time'),
  status: text('status').notNull(),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  medDateUnique: unique('uq_health_med_logs_med_date').on(t.medId, t.date),
  tgDateIdx: index('idx_health_med_logs_tg_date').on(t.tgId, t.date),
}));

// -----------------------------------------------------------------------------
// Contacts
// -----------------------------------------------------------------------------

export const contacts = table('contacts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  ownerId: integer('owner_id').notNull(),
  name: text('name').notNull(),
  surname: text('surname'),
  comment: text('comment'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  pairOwnerIdx: index('idx_contacts_pair_owner').on(t.pairId, t.ownerId),
}));

export const contactPhones = table('contact_phones', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  contactId: integer('contact_id').notNull(),
  phone: text('phone').notNull(),
  sort: integer('sort').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  contactIdx: index('idx_contact_phones_contact').on(t.contactId, t.sort),
}));

// -----------------------------------------------------------------------------
// Telegram update processing and notification idempotency
// -----------------------------------------------------------------------------

export const notificationLog = table('notification_log', {
  tgId: integer('tg_id').notNull(),
  day: text('day').notNull(),
  kind: text('kind').notNull(),
  sentAt: integer('sent_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.tgId, t.day, t.kind] }),
}));

export const telegramUpdates = table('telegram_updates', {
  updateId: integer('update_id').primaryKey(),
  receivedAt: integer('received_at').notNull(),
}, (t) => ({
  receivedIdx: index('idx_telegram_updates_received_at').on(t.receivedAt),
}));

export const telegramActionTokens = table('telegram_action_tokens', {
  token: text('token').primaryKey(),
  tgId: integer('tg_id').notNull(),
  actionType: text('action_type').notNull(),
  refId: integer('ref_id').notNull(),
  actionDate: text('action_date'),
  status: text('status'),
  groupId: text('group_id'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  consumedAt: integer('consumed_at'),
}, (t) => ({
  tgIdx: index('idx_tg_action_tokens_tg').on(t.tgId, t.expiresAt),
}));

export const telegramNotificationWidgets = table('telegram_notification_widgets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  kind: text('kind').notNull(),
  chatData: text('chat_data'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  status: text('status').notNull().default('active'),
}, (t) => ({
  chatMessageUidx: uniqueIndex('idx_tg_widgets_msg').on(t.chatId, t.messageId),
  tgStatusIdx: index('idx_tg_widgets_tg').on(t.tgId, t.status, t.expiresAt),
}));

export const passwordVaults = table('password_vaults', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull(),
  kdfAlgorithm: text('kdf_algorithm').notNull(),
  kdfParameters: text('kdf_parameters').notNull(),
  salt: text('salt').notNull(),
  wrappedDek: text('wrapped_dek').notNull(),
  wrapIv: text('wrap_iv').notNull(),
  recoveryWrappedDek: text('recovery_wrapped_dek'),
  recoveryIv: text('recovery_iv'),
  formatVersion: integer('format_version').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  ownerUidx: uniqueIndex('idx_password_vaults_owner').on(t.tgId),
}));

export const passwordEntries = table('password_entries', {
  id: text('id').primaryKey(),
  vaultId: integer('vault_id').notNull(),
  tgId: integer('tg_id').notNull(),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  formatVersion: integer('format_version').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  ownerIdx: index('idx_password_entries_owner').on(t.tgId, t.id),
  vaultIdx: index('idx_password_entries_vault').on(t.vaultId),
}));


export const memoryAttachments = table('memory_attachments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  ownerId: integer('owner_id').notNull(),
  memoryId: integer('memory_id').notNull(),
  kind: text('kind').notNull(),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  data: blob('data').notNull(),
  operationId: text('operation_id'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  operationUidx: uniqueIndex('idx_memory_attachments_operation').on(t.pairId, t.operationId),
  memoryIdx: index('idx_memory_attachments_memory').on(t.memoryId, t.id),
  ownerIdx: index('idx_memory_attachments_owner').on(t.pairId, t.memoryId),
}));

export const memoryAttachmentChunks = table('memory_attachment_chunks', {
  attachmentId: integer('attachment_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  size: integer('size').notNull(),
  data: blob('data').notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.attachmentId, t.chunkIndex] }) }));

export const memoryAttachmentUploads = table('memory_attachment_uploads', {
  id: text('id').primaryKey(),
  ownerId: integer('owner_id').notNull(),
  pairId: integer('pair_id').notNull(),
  memoryId: integer('memory_id').notNull(),
  kind: text('kind').notNull(),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  chunkSize: integer('chunk_size').notNull(),
  totalChunks: integer('total_chunks').notNull(),
  sha256: text('sha256'),
  operationId: text('operation_id'),
  status: text('status').notNull().default('pending'),
  resultAttachmentId: integer('result_attachment_id'),
  startedAt: integer('started_at'),
  completedAt: integer('completed_at'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => ({ expiresIdx: index('idx_memory_attachment_uploads_expires').on(t.expiresAt) }));

export const memoryAttachmentUploadChunks = table('memory_attachment_upload_chunks', {
  uploadId: text('upload_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  size: integer('size').notNull(),
  data: blob('data').notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.uploadId, t.chunkIndex] }) }));

export const tags = table('tags', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pairId: integer('pair_id').notNull(),
  label: text('label').notNull(),
  labelNorm: text('label_norm').notNull(),
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({ pairNormUidx: uniqueIndex('idx_tags_pair_norm').on(t.pairId, t.labelNorm) }));

export const taskTags = table('task_tags', {
  taskId: integer('task_id').notNull(),
  tagId: integer('tag_id').notNull(),
  pairId: integer('pair_id').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.taskId, t.tagId] }),
  taskIdx: index('idx_task_tags_task').on(t.taskId),
  tagIdx: index('idx_task_tags_tag').on(t.tagId),
}));

export const dateTags = table('date_tags', {
  dateId: integer('date_id').notNull(),
  tagId: integer('tag_id').notNull(),
  pairId: integer('pair_id').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.dateId, t.tagId] }),
  dateIdx: index('idx_date_tags_date').on(t.dateId),
  tagIdx: index('idx_date_tags_tag').on(t.tagId),
}));

export const memoryTags = table('memory_tags', {
  memoryId: integer('memory_id').notNull(),
  tagId: integer('tag_id').notNull(),
  pairId: integer('pair_id').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.memoryId, t.tagId] }),
  memoryIdx: index('idx_memory_tags_memory').on(t.memoryId),
  tagIdx: index('idx_memory_tags_tag').on(t.tagId),
}));


export const documentEntries = table('document_entries', {
  id: text('id').primaryKey(),
  vaultId: integer('vault_id').notNull(),
  tgId: integer('tg_id').notNull(),
  typeKey: text('type_key').notNull(),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  formatVersion: integer('format_version').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({ ownerIdx: index('idx_document_entries_owner').on(t.tgId, t.id) }));

export const documentAttachments = table('document_attachments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  documentId: text('document_id').notNull(),
  tgId: integer('tg_id').notNull(),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  data: blob('data').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({ ownerIdx: index('idx_document_attachments_owner').on(t.tgId, t.documentId, t.id) }));
