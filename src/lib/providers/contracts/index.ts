import type { LooseProviderContract } from '../types';
import { DummyVectorProviderContract } from './dummyVector.contract';
import { AwsS3VectorsProviderContract } from './awsS3Vectors.contract';
import { AzureAiSearchVectorProviderContract } from './azureAiSearchVector.contract';
import { SqliteVectorProviderContract } from './sqliteVector.contract';
import { LocalFileProviderContract } from './localFile.contract';
import { AwsS3FileProviderContract } from './awsS3Files.contract';
import { S3CompatibleFileProviderContract } from './s3Compatible.contract';
import { MongoGridFsFileProviderContract } from './mongoGridFsFiles.contract';
import { AzureBlobFileProviderContract } from './azureBlobFiles.contract';
import { MODEL_PROVIDER_CONTRACTS } from './modelContracts';
import { WEBSEARCH_PROVIDER_CONTRACTS } from './webSearchContracts';
import { MistralOcrProviderContract } from './mistralOcr.contract';
import { AzureDocumentIntelligenceProviderContract } from './azureDocumentIntelligence.contract';
import { AzureSpeechProviderContract } from './azureSpeech.contract';
import { AwsTextractProviderContract } from './awsTextract.contract';
import { GoogleDocumentAiProviderContract } from './googleDocumentAi.contract';
import { ChromaVectorProviderContract } from './chromaVector.contract';
import { ChromaCloudVectorProviderContract } from './chromaCloudVector.contract';
import { ChromaLocalVectorProviderContract } from './chromaLocalVector.contract';
import { ElasticsearchVectorProviderContract } from './elasticsearchVector.contract';
import { ElasticsearchCloudVectorProviderContract } from './elasticsearchCloudVector.contract';
import { ElasticsearchSelfHostedVectorProviderContract } from './elasticsearchSelfHostedVector.contract';
import { MilvusVectorProviderContract } from './milvusVector.contract';
import { MilvusCloudVectorProviderContract } from './milvusCloudVector.contract';
import { MilvusLocalVectorProviderContract } from './milvusLocalVector.contract';
import { MongoDbVectorProviderContract } from './mongodbVector.contract';
import { MongoCommunityVectorProviderContract } from './mongoCommunityVector.contract';
import { OramaVectorProviderContract } from './oramaVector.contract';
import { PostgresVectorProviderContract } from './postgresVector.contract';
import { SystemDefaultVectorProviderContract } from './systemDefaultVector.contract';

export const CORE_PROVIDER_CONTRACTS = [
  DummyVectorProviderContract,
  AwsS3VectorsProviderContract,
  AzureAiSearchVectorProviderContract,
  SqliteVectorProviderContract,
  LocalFileProviderContract,
  AwsS3FileProviderContract,
  S3CompatibleFileProviderContract,
  MongoGridFsFileProviderContract,
  AzureBlobFileProviderContract,
  ChromaVectorProviderContract,
  ChromaCloudVectorProviderContract,
  ChromaLocalVectorProviderContract,
  ElasticsearchVectorProviderContract,
  ElasticsearchCloudVectorProviderContract,
  ElasticsearchSelfHostedVectorProviderContract,
  MilvusVectorProviderContract,
  MilvusCloudVectorProviderContract,
  MilvusLocalVectorProviderContract,
  MongoDbVectorProviderContract,
  MongoCommunityVectorProviderContract,
  OramaVectorProviderContract,
  PostgresVectorProviderContract,
  SystemDefaultVectorProviderContract,
  ...MODEL_PROVIDER_CONTRACTS,
  ...WEBSEARCH_PROVIDER_CONTRACTS,
  MistralOcrProviderContract,
  AzureDocumentIntelligenceProviderContract,
  AzureSpeechProviderContract,
  AwsTextractProviderContract,
  GoogleDocumentAiProviderContract,
] as unknown as LooseProviderContract[];
