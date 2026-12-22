import { rspc } from "@/utils/rspcClient"
import { Button, Switch } from "@gd/ui"
import { Trans, useTransContext } from "@gd/i18n"
import { createResource, Show } from "solid-js"
import PageTitle from "./components/PageTitle"
import RowsContainer from "./components/RowsContainer"
import Row from "./components/Row"
import Title from "./components/Title"
import RightHandSide from "./components/RightHandSide"
import { useModal } from "@/managers/ModalsManager"

const Privacy = () => {
  const [t] = useTransContext()
  const invitations = rspc.createQuery(() => ({
    queryKey: ["settings.getSurveyInvitations"]
  }))
  const updateInvitations = rspc.createMutation(() => ({
    mutationKey: ["settings.setSurveyInvitations"]
  }))
  const modalsContext = useModal()
  const [cmpAvailable] = createResource(() =>
    window.isAdPrivacySettingsAvailable()
  )

  return (
    <>
      <PageTitle>
        <Trans key="settings:_trn_privacy" />
      </PageTitle>
      <RowsContainer>
        <Show when={cmpAvailable()}>
          <Row>
            <Title
              description={
                <Trans key="settings:_trn_ads_personalization_text" />
              }
            >
              <Trans key="settings:_trn_ads_personalization_title" />
            </Title>
            <RightHandSide>
              <Button
                type="secondary"
                size="small"
                rounded={false}
                onClick={() => {
                  window.openAdPrivacySettings()
                }}
              >
                <Trans key="auth:_trn_login.manage" />
              </Button>
            </RightHandSide>
          </Row>
        </Show>
        <Row>
          <Title
            description={<Trans key="settings:_trn_survey_invitations_text" />}
          >
            <Trans key="settings:_trn_survey_invitations" />
          </Title>
          <RightHandSide>
            <Switch
              aria-label={t("settings:_trn_survey_invitations")}
              checked={invitations.data === true}
              disabled={
                invitations.data === undefined || updateInvitations.isPending
              }
              onChange={(event) =>
                updateInvitations.mutate(event.currentTarget.checked)
              }
            />
          </RightHandSide>
        </Row>
        <Row>
          <Title class="pr-4">
            <Trans key="settings:_trn_documents_title" />
          </Title>
          <RightHandSide class="flex flex-wrap justify-end gap-x-6 gap-y-2">
            <button
              type="button"
              class="text-primary-100 hover:text-primary-50 inline-flex items-center gap-2 py-2 text-sm hover:underline underline-offset-4"
              onClick={() =>
                modalsContext?.openModal({ name: "privacyStatement" })
              }
            >
              <span
                class="i-hugeicons:shield-user h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <Trans key="settings:_trn_privacy_policy" />
            </button>
            <button
              type="button"
              class="text-primary-100 hover:text-primary-50 inline-flex items-center gap-2 py-2 text-sm hover:underline underline-offset-4"
              onClick={() =>
                modalsContext?.openModal({ name: "termsAndConditions" })
              }
            >
              <span
                class="i-hugeicons:file-02 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <Trans key="settings:_trn_terms_of_service" />
            </button>
          </RightHandSide>
        </Row>
      </RowsContainer>
    </>
  )
}

export default Privacy
