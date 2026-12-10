--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--



--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--



--
-- Name: advance_item_revision_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.advance_item_revision_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  IF NEW.last_save_id IS NOT DISTINCT FROM OLD.last_save_id THEN
    NEW.last_save_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: apply_row_timestamps_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.apply_row_timestamps_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.time_created := COALESCE(NEW.time_created, CURRENT_TIMESTAMP);
    NEW.time_modified := COALESCE(NEW.time_modified, CURRENT_TIMESTAMP);
  ELSE
    NEW.time_created := OLD.time_created;
    IF current_setting('app.keep_time_modified', true) = 'on' THEN
      NEW.time_modified := OLD.time_modified;
    ELSE
      NEW.time_modified := CURRENT_TIMESTAMP;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: touch_tagged_items_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.touch_tagged_items_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE public.workspace_item_v1 SET last_save_id=NULL WHERE EXISTS
    (SELECT 1 FROM public.user_workspace_v1 WHERE id=OLD.workspace_id) AND id IN
    (SELECT item_id FROM public.item_tag_link_v1 WHERE tag_id=OLD.id);
  RETURN OLD;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: item_tag_link_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.item_tag_link_v1 (
    item_id integer NOT NULL,
    tag_id integer NOT NULL,
    workspace_id integer NOT NULL
);


--
-- Name: user_api_token_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_api_token_v1 (
    id integer NOT NULL,
    user_id integer NOT NULL,
    token_hash text NOT NULL,
    time_created timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    time_last_used timestamp with time zone
);


--
-- Name: user_api_token_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_api_token_v1 ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.user_api_token_v1_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_item_trash_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_item_trash_v1 (
    id integer NOT NULL,
    user_id integer NOT NULL,
    workspace_id integer,
    workspace_label text NOT NULL,
    item jsonb NOT NULL,
    time_deleted timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_item_trash_v1_item_object_check CHECK ((jsonb_typeof(item) = 'object'::text))
);


--
-- Name: user_item_trash_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_item_trash_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_item_trash_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_item_trash_v1_id_seq OWNED BY public.user_item_trash_v1.id;


--
-- Name: workspace_item_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_item_v1 (
    id integer NOT NULL,
    workspace_id integer NOT NULL,
    status_id integer,
    description text,
    time_due timestamp with time zone,
    time_remind timestamp with time zone,
    description_embedding public.vector(1024),
    embedding_model text,
    embedding_updated_at timestamp with time zone,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    category_id integer,
    subcategory_id integer,
    uid uuid DEFAULT gen_random_uuid() NOT NULL,
    time_start timestamp with time zone,
    time_end timestamp with time zone,
    entry_date date,
    revision integer DEFAULT 1 NOT NULL,
    last_save_id uuid,
    CONSTRAINT workspace_item_v1_content_check CHECK (((COALESCE(description, ''::text) ~ '[^\t\n\v\f\r    -     　﻿]'::text) OR (time_start IS NOT NULL) OR (entry_date IS NOT NULL))),
    CONSTRAINT workspace_item_v1_status_requires_text_check CHECK (((status_id IS NULL) OR (COALESCE(description, ''::text) ~ '[^\t\n\v\f\r    -     　﻿]'::text))),
    CONSTRAINT workspace_item_v1_subcategory_requires_category_check CHECK (((subcategory_id IS NULL) OR (category_id IS NOT NULL))),
    CONSTRAINT workspace_item_v1_time_block_complete_check CHECK (((time_start IS NULL) = (time_end IS NULL))),
    CONSTRAINT workspace_item_v1_time_block_order_check CHECK ((time_end >= time_start))
);


--
-- Name: user_note_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_note_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_note_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_note_v1_id_seq OWNED BY public.workspace_item_v1.id;


--
-- Name: user_password_reset_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_password_reset_v1 (
    request_id uuid NOT NULL,
    user_id integer NOT NULL,
    credential_version integer NOT NULL,
    code_hash text,
    requested_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: user_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_v1 (
    id integer NOT NULL,
    username text NOT NULL,
    email text,
    phone text,
    time_created timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    time_modified timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    password text,
    is_anonymous boolean DEFAULT false NOT NULL,
    credential_version integer DEFAULT 0 NOT NULL,
    CONSTRAINT user_v1_preferences_object_check CHECK ((jsonb_typeof(preferences) = 'object'::text))
);


--
-- Name: user_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_v1 ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.user_v1_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_workspace_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_workspace_v1 (
    id integer NOT NULL,
    user_id integer NOT NULL,
    label text NOT NULL,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    uid uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT user_workspace_v1_label_normalized_check CHECK (((label <> ''::text) AND (label = lower(btrim(label)))))
);


--
-- Name: user_workspace_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_workspace_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_workspace_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_workspace_v1_id_seq OWNED BY public.user_workspace_v1.id;


--
-- Name: workspace_category_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_category_v1 (
    id integer NOT NULL,
    workspace_id integer NOT NULL,
    label text NOT NULL,
    category_embedding public.vector(1024),
    embedding_model text,
    embedding_updated_at timestamp with time zone,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_category_v1_label_normalized_check CHECK (((label <> ''::text) AND (label = lower(btrim(label))))),
    CONSTRAINT workspace_category_v1_label_not_reserved_check CHECK ((lower(btrim(label, ((((((((((((((((((((((((chr(9) || chr(10)) || chr(11)) || chr(12)) || chr(13)) || chr(32)) || chr(160)) || chr(5760)) || chr(8192)) || chr(8193)) || chr(8194)) || chr(8195)) || chr(8196)) || chr(8197)) || chr(8198)) || chr(8199)) || chr(8200)) || chr(8201)) || chr(8202)) || chr(8232)) || chr(8233)) || chr(8239)) || chr(8287)) || chr(12288)) || chr(65279)))) <> 'uncategorized'::text))
);


--
-- Name: workspace_category_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.workspace_category_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: workspace_category_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.workspace_category_v1_id_seq OWNED BY public.workspace_category_v1.id;


--
-- Name: workspace_status_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_status_v1 (
    id integer NOT NULL,
    workspace_id integer NOT NULL,
    label text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_status_v1_label_normalized_check CHECK (((label <> ''::text) AND (label = lower(btrim(label))))),
    CONSTRAINT workspace_status_v1_position_check CHECK (("position" >= 0))
);


--
-- Name: workspace_status_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.workspace_status_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: workspace_status_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.workspace_status_v1_id_seq OWNED BY public.workspace_status_v1.id;


--
-- Name: workspace_subcategory_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_subcategory_v1 (
    id integer NOT NULL,
    category_id integer NOT NULL,
    label text NOT NULL,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_subcategory_v1_label_normalized_check CHECK (((label <> ''::text) AND (label = lower(btrim(label)))))
);


--
-- Name: workspace_subcategory_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.workspace_subcategory_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: workspace_subcategory_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.workspace_subcategory_v1_id_seq OWNED BY public.workspace_subcategory_v1.id;


--
-- Name: workspace_tag_v1; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_tag_v1 (
    id integer NOT NULL,
    workspace_id integer NOT NULL,
    label text NOT NULL,
    tag_embedding public.vector(1024),
    embedding_model text,
    embedding_updated_at timestamp with time zone,
    time_created timestamp with time zone DEFAULT now() NOT NULL,
    time_modified timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_tag_v1_label_normalized_check CHECK (((label <> ''::text) AND (label = lower(btrim(label)))))
);


--
-- Name: workspace_tag_v1_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.workspace_tag_v1_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: workspace_tag_v1_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.workspace_tag_v1_id_seq OWNED BY public.workspace_tag_v1.id;


--
-- Name: user_item_trash_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_item_trash_v1 ALTER COLUMN id SET DEFAULT nextval('public.user_item_trash_v1_id_seq'::regclass);


--
-- Name: user_workspace_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1 ALTER COLUMN id SET DEFAULT nextval('public.user_workspace_v1_id_seq'::regclass);


--
-- Name: workspace_category_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_category_v1 ALTER COLUMN id SET DEFAULT nextval('public.workspace_category_v1_id_seq'::regclass);


--
-- Name: workspace_item_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1 ALTER COLUMN id SET DEFAULT nextval('public.user_note_v1_id_seq'::regclass);


--
-- Name: workspace_status_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_status_v1 ALTER COLUMN id SET DEFAULT nextval('public.workspace_status_v1_id_seq'::regclass);


--
-- Name: workspace_subcategory_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_subcategory_v1 ALTER COLUMN id SET DEFAULT nextval('public.workspace_subcategory_v1_id_seq'::regclass);


--
-- Name: workspace_tag_v1 id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_tag_v1 ALTER COLUMN id SET DEFAULT nextval('public.workspace_tag_v1_id_seq'::regclass);


--
-- Name: item_tag_link_v1 item_tag_link_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_tag_link_v1
    ADD CONSTRAINT item_tag_link_v1_pkey PRIMARY KEY (item_id, tag_id);


--
-- Name: user_api_token_v1 user_api_token_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_api_token_v1
    ADD CONSTRAINT user_api_token_v1_pkey PRIMARY KEY (id);


--
-- Name: user_api_token_v1 user_api_token_v1_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_api_token_v1
    ADD CONSTRAINT user_api_token_v1_token_hash_key UNIQUE (token_hash);


--
-- Name: user_item_trash_v1 user_item_trash_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_item_trash_v1
    ADD CONSTRAINT user_item_trash_v1_pkey PRIMARY KEY (id);


--
-- Name: user_password_reset_v1 user_password_reset_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_password_reset_v1
    ADD CONSTRAINT user_password_reset_v1_pkey PRIMARY KEY (request_id);


--
-- Name: user_v1 user_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_v1
    ADD CONSTRAINT user_v1_pkey PRIMARY KEY (id);


--
-- Name: user_v1 user_v1_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_v1
    ADD CONSTRAINT user_v1_username_key UNIQUE (username);


--
-- Name: user_workspace_v1 user_workspace_v1_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1
    ADD CONSTRAINT user_workspace_v1_id_user_id_key UNIQUE (id, user_id);


--
-- Name: user_workspace_v1 user_workspace_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1
    ADD CONSTRAINT user_workspace_v1_pkey PRIMARY KEY (id);


--
-- Name: user_workspace_v1 user_workspace_v1_uid_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1
    ADD CONSTRAINT user_workspace_v1_uid_key UNIQUE (uid);


--
-- Name: user_workspace_v1 user_workspace_v1_user_id_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1
    ADD CONSTRAINT user_workspace_v1_user_id_label_key UNIQUE (user_id, label);


--
-- Name: workspace_category_v1 workspace_category_v1_id_workspace_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_category_v1
    ADD CONSTRAINT workspace_category_v1_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: workspace_category_v1 workspace_category_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_category_v1
    ADD CONSTRAINT workspace_category_v1_pkey PRIMARY KEY (id);


--
-- Name: workspace_category_v1 workspace_category_v1_workspace_id_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_category_v1
    ADD CONSTRAINT workspace_category_v1_workspace_id_label_key UNIQUE (workspace_id, label);


--
-- Name: workspace_item_v1 workspace_item_v1_id_workspace_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: workspace_item_v1 workspace_item_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_pkey PRIMARY KEY (id);


--
-- Name: workspace_item_v1 workspace_item_v1_uid_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_uid_key UNIQUE (uid);


--
-- Name: workspace_status_v1 workspace_status_v1_id_workspace_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_status_v1
    ADD CONSTRAINT workspace_status_v1_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: workspace_status_v1 workspace_status_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_status_v1
    ADD CONSTRAINT workspace_status_v1_pkey PRIMARY KEY (id);


--
-- Name: workspace_status_v1 workspace_status_v1_workspace_id_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_status_v1
    ADD CONSTRAINT workspace_status_v1_workspace_id_label_key UNIQUE (workspace_id, label);


--
-- Name: workspace_subcategory_v1 workspace_subcategory_v1_category_id_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_subcategory_v1
    ADD CONSTRAINT workspace_subcategory_v1_category_id_label_key UNIQUE (category_id, label);


--
-- Name: workspace_subcategory_v1 workspace_subcategory_v1_id_category_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_subcategory_v1
    ADD CONSTRAINT workspace_subcategory_v1_id_category_id_key UNIQUE (id, category_id);


--
-- Name: workspace_subcategory_v1 workspace_subcategory_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_subcategory_v1
    ADD CONSTRAINT workspace_subcategory_v1_pkey PRIMARY KEY (id);


--
-- Name: workspace_tag_v1 workspace_tag_v1_id_workspace_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_tag_v1
    ADD CONSTRAINT workspace_tag_v1_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: workspace_tag_v1 workspace_tag_v1_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_tag_v1
    ADD CONSTRAINT workspace_tag_v1_pkey PRIMARY KEY (id);


--
-- Name: workspace_tag_v1 workspace_tag_v1_workspace_id_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_tag_v1
    ADD CONSTRAINT workspace_tag_v1_workspace_id_label_key UNIQUE (workspace_id, label);


--
-- Name: item_tag_link_v1_tag_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX item_tag_link_v1_tag_id_idx ON public.item_tag_link_v1 USING btree (tag_id);


--
-- Name: user_api_token_v1_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_api_token_v1_user_id_idx ON public.user_api_token_v1 USING btree (user_id);


--
-- Name: user_item_trash_v1_user_id_time_deleted_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_item_trash_v1_user_id_time_deleted_idx ON public.user_item_trash_v1 USING btree (user_id, time_deleted DESC, id DESC);


--
-- Name: user_item_trash_v1_workspace_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_item_trash_v1_workspace_id_idx ON public.user_item_trash_v1 USING btree (workspace_id);


--
-- Name: user_v1_is_anonymous_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_v1_is_anonymous_idx ON public.user_v1 USING btree (is_anonymous) WHERE (is_anonymous = true);


--
-- Name: user_workspace_v1_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_workspace_v1_user_id_idx ON public.user_workspace_v1 USING btree (user_id);


--
-- Name: workspace_category_v1_category_embedding_hnsw_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_category_v1_category_embedding_hnsw_idx ON public.workspace_category_v1 USING hnsw (category_embedding public.vector_cosine_ops);


--
-- Name: workspace_category_v1_workspace_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_category_v1_workspace_id_idx ON public.workspace_category_v1 USING btree (workspace_id);


--
-- Name: workspace_item_v1_category_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_category_id_idx ON public.workspace_item_v1 USING btree (category_id);


--
-- Name: workspace_item_v1_description_embedding_hnsw_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_description_embedding_hnsw_idx ON public.workspace_item_v1 USING hnsw (description_embedding public.vector_cosine_ops);


--
-- Name: workspace_item_v1_journal_day_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX workspace_item_v1_journal_day_key ON public.workspace_item_v1 USING btree (workspace_id, entry_date) WHERE (entry_date IS NOT NULL);


--
-- Name: workspace_item_v1_status_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_status_id_idx ON public.workspace_item_v1 USING btree (status_id);


--
-- Name: workspace_item_v1_subcategory_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_subcategory_id_idx ON public.workspace_item_v1 USING btree (subcategory_id);


--
-- Name: workspace_item_v1_workspace_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_workspace_id_idx ON public.workspace_item_v1 USING btree (workspace_id);


--
-- Name: workspace_item_v1_workspace_id_time_start_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_item_v1_workspace_id_time_start_idx ON public.workspace_item_v1 USING btree (workspace_id, time_start) WHERE (time_start IS NOT NULL);


--
-- Name: workspace_status_v1_workspace_id_position_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_status_v1_workspace_id_position_idx ON public.workspace_status_v1 USING btree (workspace_id, "position", id);


--
-- Name: workspace_tag_v1_tag_embedding_hnsw_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_tag_v1_tag_embedding_hnsw_idx ON public.workspace_tag_v1 USING hnsw (tag_embedding public.vector_cosine_ops);


--
-- Name: workspace_tag_v1_workspace_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_tag_v1_workspace_id_idx ON public.workspace_tag_v1 USING btree (workspace_id);


--
-- Name: user_v1 user_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER user_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.user_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: user_workspace_v1 user_workspace_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER user_workspace_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.user_workspace_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_category_v1 workspace_category_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_category_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.workspace_category_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_item_v1 workspace_item_v1_advance_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_item_v1_advance_revision BEFORE UPDATE OF workspace_id, category_id, subcategory_id, status_id, description, time_start, time_end, entry_date, time_due, time_remind, last_save_id ON public.workspace_item_v1 FOR EACH ROW EXECUTE FUNCTION public.advance_item_revision_v1();


--
-- Name: workspace_item_v1 workspace_item_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_item_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.workspace_item_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_status_v1 workspace_status_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_status_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.workspace_status_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_subcategory_v1 workspace_subcategory_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_subcategory_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.workspace_subcategory_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_tag_v1 workspace_tag_v1_apply_row_timestamps_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_tag_v1_apply_row_timestamps_v1 BEFORE INSERT OR UPDATE ON public.workspace_tag_v1 FOR EACH ROW EXECUTE FUNCTION public.apply_row_timestamps_v1();


--
-- Name: workspace_tag_v1 workspace_tag_v1_touch_items; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspace_tag_v1_touch_items BEFORE DELETE ON public.workspace_tag_v1 FOR EACH ROW EXECUTE FUNCTION public.touch_tagged_items_v1();


--
-- Name: item_tag_link_v1 item_tag_link_v1_item_workspace_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_tag_link_v1
    ADD CONSTRAINT item_tag_link_v1_item_workspace_fkey FOREIGN KEY (item_id, workspace_id) REFERENCES public.workspace_item_v1(id, workspace_id) ON DELETE CASCADE;


--
-- Name: item_tag_link_v1 item_tag_link_v1_tag_workspace_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_tag_link_v1
    ADD CONSTRAINT item_tag_link_v1_tag_workspace_fkey FOREIGN KEY (tag_id, workspace_id) REFERENCES public.workspace_tag_v1(id, workspace_id) ON DELETE CASCADE;


--
-- Name: user_api_token_v1 user_api_token_v1_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_api_token_v1
    ADD CONSTRAINT user_api_token_v1_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_v1(id) ON DELETE CASCADE;


--
-- Name: user_item_trash_v1 user_item_trash_v1_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_item_trash_v1
    ADD CONSTRAINT user_item_trash_v1_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_v1(id) ON DELETE CASCADE;


--
-- Name: user_item_trash_v1 user_item_trash_v1_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_item_trash_v1
    ADD CONSTRAINT user_item_trash_v1_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.user_workspace_v1(id) ON DELETE SET NULL;


--
-- Name: user_password_reset_v1 user_password_reset_v1_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_password_reset_v1
    ADD CONSTRAINT user_password_reset_v1_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_v1(id) ON DELETE CASCADE;


--
-- Name: user_workspace_v1 user_workspace_v1_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_workspace_v1
    ADD CONSTRAINT user_workspace_v1_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_v1(id) ON DELETE CASCADE;


--
-- Name: workspace_category_v1 workspace_category_v1_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_category_v1
    ADD CONSTRAINT workspace_category_v1_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.user_workspace_v1(id) ON DELETE CASCADE;


--
-- Name: workspace_item_v1 workspace_item_v1_category_workspace_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_category_workspace_fkey FOREIGN KEY (category_id, workspace_id) REFERENCES public.workspace_category_v1(id, workspace_id);


--
-- Name: workspace_item_v1 workspace_item_v1_status_workspace_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_status_workspace_fkey FOREIGN KEY (status_id, workspace_id) REFERENCES public.workspace_status_v1(id, workspace_id) ON DELETE RESTRICT;


--
-- Name: workspace_item_v1 workspace_item_v1_subcategory_category_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_subcategory_category_fkey FOREIGN KEY (subcategory_id, category_id) REFERENCES public.workspace_subcategory_v1(id, category_id) ON UPDATE CASCADE;


--
-- Name: workspace_item_v1 workspace_item_v1_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_item_v1
    ADD CONSTRAINT workspace_item_v1_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.user_workspace_v1(id) ON DELETE CASCADE;


--
-- Name: workspace_status_v1 workspace_status_v1_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_status_v1
    ADD CONSTRAINT workspace_status_v1_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.user_workspace_v1(id) ON DELETE CASCADE;


--
-- Name: workspace_subcategory_v1 workspace_subcategory_v1_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_subcategory_v1
    ADD CONSTRAINT workspace_subcategory_v1_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.workspace_category_v1(id) ON DELETE CASCADE;


--
-- Name: workspace_tag_v1 workspace_tag_v1_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_tag_v1
    ADD CONSTRAINT workspace_tag_v1_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.user_workspace_v1(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--
