-- Chat-Z · jalankan di Supabase → SQL Editor
create table if not exists profiles (
  id uuid primary key,              -- sama dengan auth.users.id
  phone text unique not null,
  name text not null,
  created_at timestamptz default now()
);
create table if not exists chats (
  id text primary key,
  type text not null check (type in ('channel','group')),
  name text not null,
  created_at timestamptz default now()
);
create table if not exists members (
  chat_id text references chats(id) on delete cascade,
  user_id uuid references profiles(id) on delete cascade,
  role text not null default 'member' check (role in ('admin','member')),
  primary key (chat_id, user_id)
);
create table if not exists messages (
  id text primary key,
  chat_id text not null references chats(id) on delete cascade,
  sender_id uuid,
  from_phone text not null,         -- nomor pengirim, atau 'bot'
  name text not null,
  type text not null check (type in ('text','signal','sys')),
  text text,
  sig jsonb,                        -- isi kartu signal
  t bigint not null,                -- waktu dibuat (ms)
  u bigint not null                 -- waktu terakhir diubah (ms), dipakai sinkronisasi
);
create index if not exists messages_chat_u on messages (chat_id, u);

-- Semua akses lewat Worker (service_role). Kunci tabel dari akses langsung:
alter table profiles enable row level security;
alter table chats enable row level security;
alter table members enable row level security;
alter table messages enable row level security;

insert into chats (id, type, name) values
  ('ch_signal','channel','Alu Signal Z · Auto Signal'),
  ('gr_vip','group','Ruang VIP')
on conflict do nothing;
