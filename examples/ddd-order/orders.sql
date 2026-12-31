create table orders (
  id text primary key,
  lines jsonb not null,
  status text not null,
  version integer not null
);
