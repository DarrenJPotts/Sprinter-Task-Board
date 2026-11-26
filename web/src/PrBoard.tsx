import { type ReactNode, useState } from 'react'

import { PR_LANES, isReviewWaiting, prLane, prReason } from '../../shared/model'
import type { PillColor, PrLane } from '../../shared/model'
import type { Rules } from '../../shared/workflow'
import type { Checks, MyPr, PlanHint, ReviewPr, Story } from '../../shared/types'
import { Tag } from './Card'
import { ask } from './Dialog'

// Done keeps two weeks of completed PRs; the latest few are enough to see what just landed.
const DONE_SHOWN = 6

const KIND: Record<MyPr['kind'], string> = { spec: 'Spec', impl: 'Impl', ship: 'Ship', other: '' }

const CHECKS: Record<Checks, { color: PillColor; text: string } | undefined> = {
  none: undefined,
  running: { color: 'yellow', text: '⏳ build running' },
  pass: { color: 'green', text: '✓ build passed' },
  fail: { color: 'red', text: '✗ build failed' },
}

// Your own open PRs: the ones waiting on you first, then those ready to complete, then those waiting on a reviewer.
const MOVE_ORDER: Record<PrLane, number> = { mine: 0, ready: 1, theirs: 2, done: 3 }
const LANE_OF = new Map(PR_LANES.map(lane => [lane.lane, lane]))

/** How long ago, roughly: "just now", "5 h", "3 d". */
function since(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : NaN
  if (Number.isNaN(at)) return ''
  const hours = Math.floor((now - at) / 3_600_000)
  if (hours < 1) return 'just now'
  if (hours < 24) return `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

const oldestFirst = <T extends { createdAt: string }>(list: T[]) => [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

type Props = {
  prs: MyPr[]
  stories: Map<string, Story>
  rules: Rules
  hints: Record<string, PlanHint>
  /** Work-item ids whose chat is open in a pane. */
  isShown: (key: string) => boolean
  /** Opens the story's tab, where its next command runs. */
  onOpenStory: (key: string) => void
  /** How the tracker writes an item id: AB#123 or #123. */
  refOf: (id: number) => string
  /** Other people's open PRs. */
  reviews: ReviewPr[]
  isReviewerUp: boolean
  /** Has the Reviewer draft a review of one PR, starting it first when it is not running. */
  onDraftReview: (id: number) => void
  /** Has the running Reviewer post its drafted review of one PR, or of every PR. */
  onPostReview: (id: number | 'all') => void
}

/**
 * Other people's PRs by what they need from you (a first review, or nothing more: approved already), then your own
 * open PRs, your completed ones, and other people's that are not ready for review.
 */
export function PrBoard({ prs, stories, rules, hints, isShown, onOpenStory, refOf, reviews, isReviewerUp, onDraftReview, onPostReview }: Props) {
  const now = Date.now()
  const [isAllDone, setIsAllDone] = useState(false)

  const needsReview = oldestFirst(reviews.filter(isReviewWaiting))
  const approved = oldestFirst(reviews.filter(pr => !pr.isDraft && pr.approvals > 0 && pr.changesAsked === 0))
  const notReady = oldestFirst(reviews.filter(pr => pr.isDraft || pr.changesAsked > 0))
  const open = oldestFirst(prs.filter(pr => !pr.isCompleted)).sort((a, b) => MOVE_ORDER[prLane(a)] - MOVE_ORDER[prLane(b)])
  const done = prs.filter(pr => pr.isCompleted).sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''))
  const doneShown = isAllDone ? done : done.slice(0, DONE_SHOWN)

  const review = (pr: ReviewPr) => (
    <ReviewCard key={pr.id} pr={pr} isReviewerUp={isReviewerUp} now={now} onDraftReview={onDraftReview} onPostReview={onPostReview} />
  )
  const mine = (pr: MyPr) => (
    <PrCard
      key={pr.id}
      pr={pr}
      story={pr.storyId ? stories.get(String(pr.storyId)) : undefined}
      rules={rules}
      hint={pr.storyId ? hints[pr.storyId] : undefined}
      isSelected={pr.storyId ? isShown(String(pr.storyId)) : false}
      now={now}
      onOpenStory={onOpenStory}
      refOf={refOf}
    />
  )

  return (
    <>
      <Lane
        name="Needs review"
        color="purple"
        count={needsReview.length}
        empty="Nothing waiting on a review."
        title="Other people's PRs nobody has approved yet"
        action={
          isReviewerUp && needsReview.length > 0 ? (
            <button
              className="tool"
              title="Post every review the Reviewer has drafted"
              onClick={async () =>
                (await ask({
                  title: 'Post every drafted review?',
                  body: 'Each drafted review goes up on its PR, where its author and the other reviewers see it.',
                  confirm: 'Post all',
                })) && onPostReview('all')
              }
            >
              Post all
            </button>
          ) : undefined
        }
      >
        {needsReview.map(review)}
      </Lane>
      <Lane name="Has approvals" color="green" count={approved.length} empty="None." title="Other people's PRs someone has approved already">
        {approved.map(review)}
      </Lane>
      <Lane
        name="My PRs"
        color="blue"
        count={open.length}
        badge={open.filter(pr => prLane(pr) === 'mine').length}
        empty="No open PRs of yours."
        title="Your open PRs, the ones waiting on you first"
      >
        {open.map(mine)}
      </Lane>
      <Lane name="Done" color="gray" count={done.length} empty="None in the last two weeks." title="Your PRs completed in the last two weeks, latest first">
        {doneShown.map(mine)}
        {done.length > DONE_SHOWN && (
          <button className="tool" onClick={() => setIsAllDone(!isAllDone)}>
            {isAllDone ? 'Show fewer' : `Show all ${done.length}`}
          </button>
        )}
      </Lane>
      <Lane name="Not ready" color="gray" count={notReady.length} empty="None." title="Other people's drafts, and PRs a reviewer sent back to their author">
        {notReady.map(review)}
      </Lane>
    </>
  )
}

function Lane(props: { name: string; color: PillColor; count: number; badge?: number; empty: string; title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className={`lane ${props.color}`}>
      <div className="lane-head" title={props.title}>
        <Tag color={props.color}>{props.name}</Tag>
        <span className="count">{props.count}</span>
        {props.badge ? (
          <span className="badge" title="Waiting on you">
            {props.badge} on you
          </span>
        ) : null}
        {props.action && <span className="lane-action">{props.action}</span>}
      </div>
      <div className="cards">
        {props.count === 0 && <p className="lane-empty">{props.empty}</p>}
        {props.children}
      </div>
    </div>
  )
}

function PrCard(props: {
  pr: MyPr
  story?: Story
  rules: Rules
  hint?: PlanHint
  isSelected: boolean
  now: number
  onOpenStory: (key: string) => void
  refOf: (id: number) => string
}) {
  const { pr, story, rules, now } = props
  const lane = prLane(pr)
  const move = LANE_OF.get(lane)!
  const checks = CHECKS[pr.checks]
  // A story on your board opens its tab; any other PR opens in the tracker.
  const open = () => (story ? props.onOpenStory(String(story.id)) : window.open(pr.url, '_blank'))
  const age = lane === 'done' ? `completed ${since(pr.closedAt, now)} ago` : `open ${since(pr.createdAt, now)}`
  // Only where the move is yours is there a command to run; a reviewer's or a finished PR has none.
  const command = story && (lane === 'mine' || lane === 'ready') ? rules.nextCommand(story, props.hint).replace(` ${story.id}`, '') : ''

  return (
    <div
      className={`card pr-card ${lane}${props.isSelected ? ' on' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={`PR ${pr.id} ${pr.title}`}
      title={story ? `Open ${props.refOf(story.id)}` : 'Open the PR'}
      onClick={open}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      }}
    >
      <div className="card-actions" onClick={event => event.stopPropagation()}>
        <button title="Open the PR" onClick={() => window.open(pr.url, '_blank')}>
          ↗
        </button>
      </div>
      <div className="card-title">
        <span className="card-ref">PR {pr.id}</span> {pr.title}
      </div>
      <div className="pr-reason">{prReason(pr)}</div>
      <div className="card-tags">
        {lane !== 'done' && <Tag color={move.color}>{move.name}</Tag>}
        {KIND[pr.kind] && <Tag color="purple">{KIND[pr.kind]}</Tag>}
        {pr.target && (
          <span title={pr.target}>
            <Tag color="gray">→ {pr.target.replace(/^([\w-]+\/\d+)[-_].*$/, '$1')}</Tag>
          </span>
        )}
        {pr.storyId && (
          <span title={story?.title ?? 'Not on your board'}>
            <Tag color={story ? rules.colorOf(story.column) : 'gray'}>
              {props.refOf(pr.storyId)}
              {story ? ` · ${story.column}` : ''}
            </Tag>
          </span>
        )}
        {checks && lane !== 'done' && <Tag color={checks.color}>{checks.text}</Tag>}
        {pr.approvals > 0 && lane !== 'done' && <Tag color="green">✓ {pr.approvals} approved</Tag>}
      </div>
      <div className="card-foot">
        <span>{age}</span>
        {command && (
          <>
            <span>·</span>
            <span className="cmd">{command}</span>
          </>
        )}
      </div>
    </div>
  )
}

/** Someone else's PR: who opened it, where it stands, a pencil that has the Reviewer draft a review, and Post. */
function ReviewCard({
  pr,
  isReviewerUp,
  now,
  onDraftReview,
  onPostReview,
}: {
  pr: ReviewPr
  isReviewerUp: boolean
  now: number
  onDraftReview: (id: number) => void
  onPostReview: (id: number | 'all') => void
}) {
  const open = () => window.open(pr.url, '_blank')
  const state = pr.isDraft
    ? 'Draft: not ready for review yet'
    : pr.changesAsked > 0
      ? 'Changes asked: waiting on its author'
      : pr.approvals > 0
        ? `${pr.approvals} approval${pr.approvals === 1 ? '' : 's'} already`
        : 'No approval yet'
  return (
    <div
      className="card pr-card review"
      role="button"
      tabIndex={0}
      aria-label={`PR ${pr.id} ${pr.title}`}
      title="Open the PR"
      onClick={open}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      }}
    >
      <div className="card-actions" onClick={event => event.stopPropagation()}>
        <button
          title={isReviewerUp ? 'Have the Reviewer draft a review of it; nothing is posted until you press Post' : 'Start the Reviewer: its first tick drafts every waiting review'}
          onClick={() => onDraftReview(pr.id)}
        >
          ✎
        </button>
        {isReviewerUp && (
          <button
            title="Post the drafted review on the PR"
            aria-label={`Post the review of PR ${pr.id}`}
            onClick={async () =>
              (await ask({
                title: `Post the review of PR ${pr.id}?`,
                body: 'The drafted review goes up on the PR, where its author and the other reviewers see it.',
                confirm: 'Post review',
              })) && onPostReview(pr.id)
            }
          >
            ⤴
          </button>
        )}
      </div>
      <div className="card-title">
        <span className="card-ref">PR {pr.id}</span> {pr.title}
      </div>
      <div className="pr-reason">{state}</div>
      <div className="card-tags">
        {pr.isDraft && <Tag color="gray">draft</Tag>}
        {pr.approvals > 0 && <Tag color="green">✓ {pr.approvals} approved</Tag>}
        {pr.changesAsked > 0 && <Tag color="red">changes asked</Tag>}
      </div>
      <div className="card-foot">
        <span>{pr.author}</span>
        <span>·</span>
        <span>open {since(pr.createdAt, now)}</span>
      </div>
    </div>
  )
}
