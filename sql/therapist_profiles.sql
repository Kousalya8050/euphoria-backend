-- Therapists who apply through the "Partner with us" form.
-- Run once on the site's database BEFORE deploying the therapist registry API.
--
-- The form also creates a login in `users` with role = 'therapist'. Check that
-- the role column accepts it:
--   SHOW COLUMNS FROM users LIKE 'role';
-- If it is an ENUM without 'therapist', add that value while keeping all the
-- existing ones, the default and the NULL setting.
--
-- Applications start as 'pending' and are only shown in search once 'approved':
--   UPDATE therapist_profiles SET status = 'approved' WHERE id = ?;

CREATE TABLE IF NOT EXISTS therapist_profiles (
  id                 INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id            BIGINT UNSIGNED NOT NULL, -- users.id
  full_name          VARCHAR(150) NOT NULL,
  professional_title VARCHAR(150) NOT NULL,
  country_code       CHAR(2) NOT NULL,
  phone_code         CHAR(2) NOT NULL, -- country whose dial code applies
  phone              VARCHAR(20) NOT NULL,
  email              VARCHAR(255) NOT NULL,
  photo_url          VARCHAR(500) NULL,
  bio                TEXT NOT NULL,
  city               VARCHAR(120) NOT NULL,
  address            VARCHAR(255) NULL,
  postcode           VARCHAR(20) NULL,
  session_type       ENUM('in_person', 'online', 'both') NOT NULL,
  languages          JSON NOT NULL,
  website            VARCHAR(300) NULL,
  latitude           DECIMAL(9, 6) NULL,
  longitude          DECIMAL(9, 6) NULL,
  regulator          VARCHAR(255) NOT NULL,
  regulator_other    VARCHAR(255) NULL,
  licence_number     VARCHAR(100) NOT NULL,
  experience         VARCHAR(50) NOT NULL,
  qualification      VARCHAR(255) NOT NULL,
  licence_doc_key    VARCHAR(255) NULL, -- private file, for reviewers only
  support_areas      JSON NOT NULL,
  approaches         JSON NOT NULL,
  collaboration      JSON NOT NULL,
  consent_accurate   TINYINT(1) NOT NULL DEFAULT 0,
  consent_public     TINYINT(1) NOT NULL DEFAULT 0,
  consent_terms      TINYINT(1) NOT NULL DEFAULT 0,
  consented_at       DATETIME NULL,
  status             ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_therapist_user (user_id),
  KEY idx_therapist_status_country (status, country_code),
  KEY idx_therapist_licence (country_code, licence_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
