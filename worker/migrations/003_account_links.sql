-- alt (부캐) → main (본캐) account links; records merge in the browser
CREATE TABLE IF NOT EXISTS account_links (
    alt_puuid TEXT PRIMARY KEY,
    main_puuid TEXT NOT NULL,
    created_at TEXT
);
CREATE INDEX IF NOT EXISTS account_links_main ON account_links(main_puuid);
