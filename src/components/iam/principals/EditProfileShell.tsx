'use client';

import { useEffect, useMemo, useState } from 'react';
import { TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconMail, IconUser, IconUserEdit } from '@tabler/icons-react';
import FormShell, {
  FormField,
  FormRow,
  FormSection,
  SummaryGroup,
  SummaryKV,
} from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';
import { DirectoryApiError, directoryApi } from './directoryApi';
import { FormError } from './errors';
import { LockedField, ManagedBanner } from './managed';

export interface ProfileTarget {
  id: string;
  name: string;
  email: string;
  /** A service account has no sign-in address: the email is optional. */
  canLogin: boolean;
  /** Name and email live in a directory (LDAP, SSO): read-only here. */
  managed: boolean;
  provider: string | null;
  /** Cost allocation (spend showback); empty = not set. */
  department: string;
  costCenter: string;
  /** Which of the two the directory fills at every sign-in: read-only here. */
  lockedAttributes: readonly string[];
}

interface EditProfileShellProps {
  open: boolean;
  person: ProfileTarget | null;
  onClose: () => void;
  /** Called after a successful save with the fields that changed. */
  onSaved: (changed: string[]) => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ATTRIBUTE_LENGTH = 120;

type ProfileFields = { name: string; email: string; department?: string; costCenter?: string };
type ProfilePatch = { name?: string; email?: string; department?: string | null; costCenter?: string | null };

/**
 * The fields of a profile form that differ from the stored ones (only these are sent). An allocation attribute emptied
 * by the user is sent as `null`, which clears it; one the form does not carry (`undefined`) is never sent.
 */
export function profilePatch(stored: ProfileFields, draft: ProfileFields): ProfilePatch {
  const patch: ProfilePatch = {};
  const name = draft.name.trim();
  const email = draft.email.trim();
  if (name !== stored.name) patch.name = name;
  if (email !== stored.email) patch.email = email;
  for (const field of ['department', 'costCenter'] as const) {
    if (draft[field] === undefined) continue;
    const value = draft[field].trim();
    if (value !== (stored[field] ?? '')) patch[field] = value === '' ? null : value;
  }
  return patch;
}

/** Name and email of a person. Only the fields that changed are sent; a directory account is read-only. */
export default function EditProfileShell({ open, person, onClose, onSaved }: EditProfileShellProps) {
  const t = useTranslations('iamDirectory');
  const tCommon = useTranslations('common');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [department, setDepartment] = useState('');
  const [costCenter, setCostCenter] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const personId = person?.id;
  useEffect(() => {
    if (!person) return;
    setName(person.name);
    setEmail(person.email);
    setDepartment(person.department);
    setCostCenter(person.costCenter);
    setError(null);
    setSaving(false);
    // Re-seed only when another person is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personId, open]);

  const departmentLocked = person?.lockedAttributes.includes('department') === true;
  const costCenterLocked = person?.lockedAttributes.includes('costCenter') === true;
  const patch = useMemo(() => {
    if (!person) return {};
    // (a managed name or email is read-only: only the attributes the directory does not fill can be sent)
    const draft = {
      name: person.managed ? person.name : name,
      email: person.managed ? person.email : email,
      ...(departmentLocked ? {} : { department }),
      ...(costCenterLocked ? {} : { costCenter }),
    };
    return profilePatch(person, draft);
  }, [person, name, email, department, costCenter, departmentLocked, costCenterLocked]);
  const changed = Object.keys(patch);

  if (!person) return null;

  const nameValid = name.trim().length >= 2 && name.trim().length <= 120;
  const trimmedEmail = email.trim();
  const emailValid = person.canLogin
    ? EMAIL_PATTERN.test(trimmedEmail)
    : trimmedEmail === '' || EMAIL_PATTERN.test(trimmedEmail);
  const attributesValid = department.trim().length <= MAX_ATTRIBUTE_LENGTH && costCenter.trim().length <= MAX_ATTRIBUTE_LENGTH;
  // A directory account keeps its name and email in the directory, but its attributes the directory does not fill are saved here.
  const canSave = (person.managed || (nameValid && emailValid)) && changed.length > 0 && attributesValid && !saving;
  const emailTaken = error instanceof DirectoryApiError && error.code === 'email_taken';

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const result = await directoryApi.patchUser(person.id, patch);
      notifications.show({ title: tCommon('success'), message: t('profile.saved'), color: 'green' });
      onSaved(result.changed.length > 0 ? result.changed : changed);
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const summary = (
    <SummaryGroup title={t('profile.summary')}>
      <SummaryKV label={t('profile.name')} value={name.trim() || <span className="ds-faint">—</span>} />
      <SummaryKV label={t('profile.email')} value={trimmedEmail || <span className="ds-faint">—</span>} />
      <SummaryKV label={t('profile.department')} value={department.trim() || <span className="ds-faint">—</span>} />
      <SummaryKV label={t('profile.costCenter')} value={costCenter.trim() || <span className="ds-faint">—</span>} />
      <SummaryKV
        label={t('profile.changes')}
        value={changed.length === 0 ? t('profile.noChanges') : changed.map((c) => t(`profile.${c}`)).join(', ')}
      />
    </SummaryGroup>
  );

  return (
    <FormShell
      open={open}
      onClose={onClose}
      icon={<IconUserEdit size={16} />}
      title={t('profile.title', { name: person.name || person.email })}
      subtitle={t('profile.subtitle')}
      summary={summary}
      disableEscape={saving}
      primaryAction={{
        label: t('profile.save'),
        loading: saving,
        disabled: !canSave,
        onClick: () => void save(),
      }}
      secondaryAction={{ label: t('common.cancel'), onClick: onClose, disabled: saving }}
    >
      {person.managed ? <ManagedBanner provider={person.provider} fields={person.lockedAttributes.length > 0 ? t('managed.attributesHint') : undefined} /> : null}
      <FormSection number={1} title={t('profile.section')} description={t('profile.sectionHint')} done={person.managed || (nameValid && emailValid)}>
        <FormRow cols={2}>
          {person.managed ? (
            <LockedField label={t('profile.name')} value={person.name} provider={person.provider} />
          ) : (
            <FormField label={t('profile.name')} required>
              <TextInput
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                leftSection={<IconUser size={16} />}
                error={name !== '' && !nameValid ? t('profile.nameInvalid') : undefined}
                maxLength={120}
              />
            </FormField>
          )}
          {person.managed ? (
            <LockedField label={t('profile.email')} value={person.email} provider={person.provider} type="email" />
          ) : (
            <FormField label={t('profile.email')} required={person.canLogin} optional={!person.canLogin}>
              <TextInput
                type="email"
                value={email}
                onChange={(e) => setEmail(e.currentTarget.value)}
                leftSection={<IconMail size={16} />}
                error={
                  emailTaken
                    ? t('errors.email_taken')
                    : trimmedEmail !== '' && !EMAIL_PATTERN.test(trimmedEmail)
                      ? t('profile.emailInvalid')
                      : undefined
                }
              />
            </FormField>
          )}
        </FormRow>
      </FormSection>
      <FormSection number={2} title={t('profile.allocationSection')} description={t('profile.allocationHint')} done={attributesValid}>
        <FormRow cols={2}>
          {departmentLocked ? (
            <LockedField label={t('profile.department')} value={person.department} provider={person.provider} />
          ) : (
            <FormField label={t('profile.department')} optional>
              <TextInput
                value={department}
                onChange={(e) => setDepartment(e.currentTarget.value)}
                error={department.trim().length > MAX_ATTRIBUTE_LENGTH ? t('profile.attributeInvalid') : undefined}
                data-testid="profile-department"
              />
            </FormField>
          )}
          {costCenterLocked ? (
            <LockedField label={t('profile.costCenter')} value={person.costCenter} provider={person.provider} />
          ) : (
            <FormField label={t('profile.costCenter')} optional>
              <TextInput
                value={costCenter}
                onChange={(e) => setCostCenter(e.currentTarget.value)}
                error={costCenter.trim().length > MAX_ATTRIBUTE_LENGTH ? t('profile.attributeInvalid') : undefined}
                data-testid="profile-cost-center"
              />
            </FormField>
          )}
        </FormRow>
      </FormSection>
      {error && !emailTaken ? <FormError error={error} t={t} /> : null}
    </FormShell>
  );
}
